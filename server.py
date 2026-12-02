#!/usr/bin/env python3
"""Server nhỏ cho trang "Preview màn hình" (chỉ chạy trên macOS, không cần cài thêm gì).

Hộp thoại chọn màn hình của trình duyệt đôi khi không liệt kê màn hình mở rộng.
Server này đọc danh sách màn hình trực tiếp từ macOS nên xem được mọi màn hình đang kết nối.

Xem trực tiếp dùng capture.swift (ScreenCaptureKit, tới 60 khung/giây). Server tự biên dịch
file này ở lần chạy đầu (cần Command Line Tools: xcode-select --install). Nếu không biên
dịch được thì dùng lệnh `screencapture` (chỉ khoảng 5–8 khung/giây).

Chạy:   python3 server.py          (cổng mặc định 8765, đổi bằng PORT=9000 python3 server.py)
Mở:     http://localhost:8765

Lần đầu macOS sẽ hỏi quyền "Ghi màn hình" cho ứng dụng đang chạy lệnh (Terminal, iTerm...).
Server chỉ nghe trên 127.0.0.1 nên máy khác trong mạng không xem được màn hình của bạn.
"""

import ctypes
import json
import os
import struct
import subprocess
import sys
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ROOT = os.path.dirname(os.path.abspath(__file__))
HOST = '127.0.0.1'
PORT = int(os.environ.get('PORT', '8765'))
DEFAULT_FPS = 30
MAX_FPS = 60
STREAM_MAX_WIDTH = 1920   # thu nhỏ khung hình rộng hơn mức này cho nhẹ (ảnh chụp vẫn đủ độ phân giải)
JPEG_QUALITY = 0.7
HELPER_SRC = os.path.join(ROOT, 'capture.swift')
HELPER_BIN = None         # đường dẫn bộ chụp nhanh sau khi biên dịch, None = dùng screencapture

# --------------------------------------------------------------------------
# Đọc danh sách màn hình từ CoreGraphics
# --------------------------------------------------------------------------


class CGPoint(ctypes.Structure):
    _fields_ = [('x', ctypes.c_double), ('y', ctypes.c_double)]


class CGSize(ctypes.Structure):
    _fields_ = [('width', ctypes.c_double), ('height', ctypes.c_double)]


class CGRect(ctypes.Structure):
    _fields_ = [('origin', CGPoint), ('size', CGSize)]


cg = ctypes.cdll.LoadLibrary('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
cg.CGGetActiveDisplayList.argtypes = [ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_uint32)]
cg.CGGetActiveDisplayList.restype = ctypes.c_int32
cg.CGDisplayBounds.argtypes = [ctypes.c_uint32]
cg.CGDisplayBounds.restype = CGRect
cg.CGDisplayIsBuiltin.argtypes = [ctypes.c_uint32]
cg.CGDisplayIsBuiltin.restype = ctypes.c_uint32
cg.CGDisplayIsMain.argtypes = [ctypes.c_uint32]
cg.CGDisplayIsMain.restype = ctypes.c_uint32
cg.CGDisplayRotation.argtypes = [ctypes.c_uint32]
cg.CGDisplayRotation.restype = ctypes.c_double
cg.CGDisplayCopyDisplayMode.argtypes = [ctypes.c_uint32]
cg.CGDisplayCopyDisplayMode.restype = ctypes.c_void_p
cg.CGDisplayModeGetPixelWidth.argtypes = [ctypes.c_void_p]
cg.CGDisplayModeGetPixelWidth.restype = ctypes.c_size_t
cg.CGDisplayModeGetPixelHeight.argtypes = [ctypes.c_void_p]
cg.CGDisplayModeGetPixelHeight.restype = ctypes.c_size_t
cg.CGDisplayModeGetRefreshRate.argtypes = [ctypes.c_void_p]
cg.CGDisplayModeGetRefreshRate.restype = ctypes.c_double
cg.CGDisplayModeRelease.argtypes = [ctypes.c_void_p]
cg.CGDisplayModeRelease.restype = None

_names_lock = threading.Lock()
_names_cache = {'ids': None, 'names': {}}


def _display_names(ids):
    """Tên màn hình theo display ID (system_profiler chậm ~1s nên chỉ gọi khi danh sách thay đổi)."""
    with _names_lock:
        if _names_cache['ids'] == ids:
            return _names_cache['names']
        names = {}
        try:
            out = subprocess.run(
                ['system_profiler', '-json', 'SPDisplaysDataType'],
                capture_output=True, text=True, timeout=15,
            ).stdout
            for gpu in json.loads(out).get('SPDisplaysDataType', []):
                for d in gpu.get('spdisplays_ndrvs', []):
                    if d.get('_spdisplays_displayID') and d.get('_name'):
                        names[int(d['_spdisplays_displayID'])] = d['_name']
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        _names_cache.update(ids=ids, names=names)
        return names


def list_displays():
    """Danh sách màn hình theo đúng thứ tự mà `screencapture -D` dùng (1 = màn hình chính)."""
    buf = (ctypes.c_uint32 * 32)()
    count = ctypes.c_uint32(0)
    if cg.CGGetActiveDisplayList(32, buf, ctypes.byref(count)) != 0:
        return []
    ids = list(buf[: count.value])
    names = _display_names(tuple(ids))

    displays = []
    for index, did in enumerate(ids, start=1):
        rect = cg.CGDisplayBounds(did)
        mode = cg.CGDisplayCopyDisplayMode(did)
        pixel_w = pixel_h = 0
        refresh = 0.0
        if mode:
            pixel_w = cg.CGDisplayModeGetPixelWidth(mode)
            pixel_h = cg.CGDisplayModeGetPixelHeight(mode)
            refresh = cg.CGDisplayModeGetRefreshRate(mode)
            cg.CGDisplayModeRelease(mode)
        builtin = bool(cg.CGDisplayIsBuiltin(did))
        name = names.get(did)
        if builtin or not name:
            name = 'Màn hình tích hợp' if builtin else f'Màn hình {index}'
        displays.append({
            'index': index,
            'id': did,
            'name': name,
            'main': bool(cg.CGDisplayIsMain(did)),
            'builtin': builtin,
            'bounds': {
                'x': rect.origin.x, 'y': rect.origin.y,
                'width': rect.size.width, 'height': rect.size.height,
            },
            'pixels': {'width': pixel_w or rect.size.width, 'height': pixel_h or rect.size.height},
            'refreshRate': round(refresh, 2),
            'rotation': cg.CGDisplayRotation(did),
        })
    return displays


def build_helper():
    """Biên dịch capture.swift khi chưa có bản dịch hoặc file nguồn mới hơn. Lỗi thì trả về None."""
    target = os.path.join(ROOT, '.build', 'screen-capture')
    if not os.path.exists(HELPER_SRC):
        return None
    if os.path.exists(target) and os.path.getmtime(target) >= os.path.getmtime(HELPER_SRC):
        return target
    # Chưa có Command Line Tools thì gọi swiftc sẽ bật hộp thoại cài đặt, nên kiểm tra trước.
    if subprocess.run(['xcode-select', '-p'], capture_output=True).returncode != 0:
        print('Chưa có Command Line Tools (cài bằng: xcode-select --install) nên chỉ xem được khoảng 5–8 khung/giây.',
              flush=True)
        return None
    print('Đang biên dịch capture.swift để xem mượt hơn (chỉ lần đầu, vài giây)...', flush=True)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    try:
        result = subprocess.run(['swiftc', '-O', HELPER_SRC, '-o', target],
                                capture_output=True, text=True, timeout=300)
    except (OSError, subprocess.SubprocessError) as err:
        print(f'Không biên dịch được capture.swift ({err}), dùng screencapture (chậm hơn).', file=sys.stderr, flush=True)
        return None
    if result.returncode != 0:
        print('Không biên dịch được capture.swift, dùng screencapture (chậm hơn):\n' + result.stderr[-2000:],
              file=sys.stderr, flush=True)
        return None
    return target


def capture(index, path, fmt='jpg'):
    """Chụp một màn hình vào file. -x: không phát tiếng, -C: kèm con trỏ chuột."""
    try:
        result = subprocess.run(
            ['screencapture', '-x', '-C', '-D', str(index), '-t', fmt, path],
            capture_output=True, text=True, timeout=10,
        )
    except subprocess.SubprocessError as err:
        print(f'[screencapture] màn hình {index}: {err}', file=sys.stderr)
        return False
    if result.returncode != 0 or os.path.getsize(path) == 0:
        reason = (result.stderr or result.stdout).strip() or f'mã lỗi {result.returncode}'
        print(f'[screencapture] màn hình {index}: {reason}', file=sys.stderr)
        return False
    return True


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, fmt, *args):
        if '/api/' not in self.path:  # danh sách màn hình được hỏi liên tục, không cần ghi log
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def _host_allowed(self):
        # Chặn tấn công DNS rebinding: chỉ phục vụ khi được gọi đúng bằng localhost.
        host = (self.headers.get('Host') or '').rsplit(':', 1)[0].strip('[]')
        return host in ('localhost', '127.0.0.1', '::1')

    def _json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _display(self, raw):
        try:
            index = int(raw)
        except ValueError:
            return None
        return next((d for d in list_displays() if d['index'] == index), None)

    def do_HEAD(self):
        if not self._host_allowed():
            self.send_error(403)
            return
        super().do_HEAD()

    def do_GET(self):
        if not self._host_allowed():
            self.send_error(403, 'Only localhost is allowed')  # dòng trạng thái HTTP chỉ nhận ASCII
            return

        url = urlparse(self.path)
        parts = [p for p in url.path.split('/') if p]

        if url.path == '/api/displays':
            self._json(200, {'displays': list_displays(), 'fastCapture': HELPER_BIN is not None})
        elif len(parts) == 2 and parts[0] == 'stream':
            display = self._display(parts[1])
            if display is None:
                self._json(404, {'error': 'Không có màn hình này'})
                return
            fps = parse_qs(url.query).get('fps', [DEFAULT_FPS])[0]
            try:
                fps = min(max(float(fps), 0.5), MAX_FPS)
            except ValueError:
                fps = DEFAULT_FPS
            self._stream(display, fps)
        elif len(parts) == 2 and parts[0] == 'snapshot':
            display = self._display(parts[1])
            if display is None:
                self._json(404, {'error': 'Không có màn hình này'})
                return
            self._snapshot(display['index'])
        else:
            super().do_GET()

    def _snapshot(self, index):
        fd, path = tempfile.mkstemp(suffix='.png')
        os.close(fd)
        try:
            if not capture(index, path, 'png'):
                self._json(500, {'error': 'Không chụp được màn hình. Kiểm tra quyền Ghi màn hình.'})
                return
            with open(path, 'rb') as f:
                data = f.read()
            self.send_response(200)
            self.send_header('Content-Type', 'image/png')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        finally:
            os.unlink(path)

    def _stream(self, display, fps):
        """Phát MJPEG: trình duyệt hiển thị thẳng bằng thẻ <img>."""
        self.send_response(200)
        self.send_header('Content-Type', 'multipart/x-mixed-replace; boundary=frame')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True
        try:
            self.wfile.write(b'--frame\r\n')
            if not (HELPER_BIN and self._stream_fast(display['id'], fps)):
                self._stream_slow(display['index'], fps)
        except (BrokenPipeError, ConnectionResetError):
            pass  # trình duyệt đã đóng khung xem

    def _send_frame(self, jpeg):
        self.wfile.write(b'Content-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n' % len(jpeg))
        self.wfile.write(jpeg)
        # Gửi luôn dòng phân cách của khung sau để trình duyệt hiện khung này ngay, không phải đợi.
        self.wfile.write(b'\r\n--frame\r\n')
        self.wfile.flush()

    def _stream_fast(self, display_id, fps):
        """Chụp bằng capture.swift. Trả về False nếu bộ chụp không chạy được, để chuyển sang cách chậm."""
        proc = subprocess.Popen(
            [HELPER_BIN, str(display_id), str(fps), str(STREAM_MAX_WIDTH), str(JPEG_QUALITY)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        sent = False
        try:
            while True:
                header = proc.stdout.read(4)
                if len(header) < 4:
                    if not sent:
                        print('[capture] bộ chụp nhanh không chạy được, chuyển sang screencapture.',
                              file=sys.stderr, flush=True)
                    return sent
                frame = proc.stdout.read(struct.unpack('>I', header)[0])
                self._send_frame(frame)
                sent = True
        finally:
            proc.kill()
            proc.wait()
            proc.stdin.close()
            proc.stdout.close()

    def _stream_slow(self, index, fps):
        """Chụp bằng lệnh screencapture: mỗi khung mất khoảng 120 ms."""
        interval = 1.0 / fps
        fd, path = tempfile.mkstemp(suffix='.jpg')
        os.close(fd)
        try:
            while True:
                started = time.monotonic()
                if not capture(index, path, 'jpg'):
                    return
                with open(path, 'rb') as f:
                    self._send_frame(f.read())
                elapsed = time.monotonic() - started
                if elapsed < interval:
                    time.sleep(interval - elapsed)
        finally:
            os.unlink(path)


def main():
    if sys.platform != 'darwin':
        sys.exit('server.py chỉ chạy trên macOS.')
    global HELPER_BIN
    HELPER_BIN = build_helper()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    found = ', '.join(f"{d['index']}. {d['name']}" for d in list_displays())
    print(f'Đang chạy tại http://localhost:{PORT}  —  màn hình: {found}', flush=True)
    mode = f'ScreenCaptureKit, tối đa {MAX_FPS} khung/giây' if HELPER_BIN else 'screencapture, khoảng 5–8 khung/giây'
    print(f'Cách chụp: {mode}', flush=True)
    print('Nhấn Ctrl+C để dừng.', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
