// Bộ chụp màn hình nhanh cho server.py, dùng ScreenCaptureKit của macOS.
// server.py tự biên dịch file này (cần Command Line Tools) và gọi khi xem trực tiếp.
//
// Dùng:  screen-capture <displayID> [fps=30] [maxWidth=1920] [quality=0.7]
// Ghi ra stdout từng khung JPEG: 4 byte độ dài (big-endian) rồi tới dữ liệu JPEG.
// Màn hình đứng yên thì cứ ~1 giây gửi lại khung cuối để server biết người xem còn kết nối.
// Đặt biến môi trường SCREEN_CAPTURE_STATS=1 để in số khung/giây ra stderr.

import CoreImage
import CoreMedia
import Foundation
import ImageIO
import ScreenCaptureKit

signal(SIGPIPE, SIG_IGN)

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("[capture] \(message)\n".utf8))
    exit(1)
}

let args = CommandLine.arguments
guard args.count >= 2, let displayID = CGDirectDisplayID(args[1]) else {
    fail("cách dùng: screen-capture <displayID> [fps] [maxWidth] [quality]")
}
let fps = min(max(args.count > 2 ? Double(args[2]) ?? 30 : 30, 0.5), 60)
let maxWidth = max(args.count > 3 ? Int(args[3]) ?? 1920 : 1920, 320)
let quality = min(max(args.count > 4 ? Double(args[4]) ?? 0.7 : 0.7, 0.1), 1.0)
let showStats = ProcessInfo.processInfo.environment["SCREEN_CAPTURE_STATS"] == "1"

func writeAll(_ data: Data) -> Bool {
    data.withUnsafeBytes { raw -> Bool in
        guard let base = raw.baseAddress else { return true }
        var offset = 0
        while offset < raw.count {
            let n = write(STDOUT_FILENO, base + offset, raw.count - offset)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { return false }
            offset += n
        }
        return true
    }
}

final class FrameWriter: NSObject, SCStreamOutput, SCStreamDelegate {
    let queue = DispatchQueue(label: "frames", qos: .userInteractive)
    private let context = CIContext(options: [.cacheIntermediates: false])
    private let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    private var lastFrame: Data?
    private var lastSent = DispatchTime.now()
    private var timer: DispatchSourceTimer?
    private var statFrames = 0
    private var statEncode = 0.0
    private var statStart = DispatchTime.now()

    func startKeepAlive() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 1, repeating: 0.25)
        timer.setEventHandler { [weak self] in
            guard let self, let frame = self.lastFrame else { return }
            if DispatchTime.now().uptimeNanoseconds - self.lastSent.uptimeNanoseconds > 1_000_000_000 {
                self.send(frame)
            }
        }
        timer.resume()
        self.timer = timer
    }

    private func send(_ jpeg: Data) {
        var length = UInt32(jpeg.count).bigEndian
        let header = withUnsafeBytes(of: &length) { Data($0) }
        guard writeAll(header), writeAll(jpeg) else { exit(0) }  // server.py đã đóng kết nối
        lastSent = .now()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid,
              let infos = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                  as? [[SCStreamFrameInfo: Any]],
              let status = infos.first?[.status] as? Int, SCFrameStatus(rawValue: status) == .complete,
              let pixels = sampleBuffer.imageBuffer
        else { return }

        let started = DispatchTime.now()
        let options = [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): quality]
        guard let jpeg = context.jpegRepresentation(of: CIImage(cvPixelBuffer: pixels), colorSpace: colorSpace, options: options)
        else { return }
        lastFrame = jpeg
        send(jpeg)

        if showStats {
            statFrames += 1
            statEncode += Double(DispatchTime.now().uptimeNanoseconds - started.uptimeNanoseconds) / 1e6
            let elapsed = Double(DispatchTime.now().uptimeNanoseconds - statStart.uptimeNanoseconds) / 1e9
            if elapsed >= 1 {
                let line = String(format: "[capture] %.1f khung/giây, mã hoá %.1f ms/khung, %d KB/khung\n",
                                  Double(statFrames) / elapsed, statEncode / Double(statFrames), jpeg.count / 1024)
                FileHandle.standardError.write(Data(line.utf8))
                statFrames = 0
                statEncode = 0
                statStart = .now()
            }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        fail("dừng chụp: \(error.localizedDescription)")
    }
}

// server.py đóng stdin (hoặc bị tắt) thì thoát theo, kể cả khi màn hình đang đứng yên.
let stdinWatcher = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .global())
stdinWatcher.setEventHandler {
    var byte: UInt8 = 0
    if read(STDIN_FILENO, &byte, 1) <= 0 { exit(0) }
}
stdinWatcher.resume()

let writer = FrameWriter()
var activeStream: SCStream?

Task {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let display = content.displays.first(where: { $0.displayID == displayID }) else {
            fail("không thấy màn hình có ID \(displayID)")
        }
        // display.width/height tính theo point; nhân với tỉ lệ điểm ảnh thật của màn hình.
        var pixelScale = 1.0
        if let mode = CGDisplayCopyDisplayMode(displayID), mode.width > 0 {
            pixelScale = Double(mode.pixelWidth) / Double(mode.width)
        }
        let fullWidth = Double(display.width) * pixelScale
        let fullHeight = Double(display.height) * pixelScale
        let fit = min(1.0, Double(maxWidth) / fullWidth)

        let config = SCStreamConfiguration()
        config.width = Int((fullWidth * fit).rounded()) & ~1
        config.height = Int((fullHeight * fit).rounded()) & ~1
        config.minimumFrameInterval = CMTime(seconds: 1 / fps, preferredTimescale: 600)
        config.queueDepth = 5
        config.showsCursor = true
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.colorSpaceName = CGColorSpace.sRGB

        let stream = SCStream(filter: SCContentFilter(display: display, excludingWindows: []),
                              configuration: config, delegate: writer)
        try stream.addStreamOutput(writer, type: .screen, sampleHandlerQueue: writer.queue)
        try await stream.startCapture()
        activeStream = stream
        writer.startKeepAlive()
    } catch {
        fail(error.localizedDescription)
    }
}

dispatchMain()
