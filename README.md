# Preview màn hình

Trang web xem các màn hình đang kết nối với máy tính và xem trực tiếp nội dung của từng màn hình.

**Dùng online:** https://huuhuybn.github.io/screen-preview/

## Cách dùng

1. Mở trang bằng Chrome hoặc Edge.
2. Bấm **+ Chọn màn hình để xem**, rồi chọn màn hình trong hộp thoại của trình duyệt. Trình duyệt truyền hình trực tiếp, tới 60 khung/giây.
3. Bấm **Quét màn hình** và cho phép quyền "Quản lý cửa sổ" để thấy danh sách và sơ đồ của tất cả màn hình.
4. Bấm **Phóng to** để khung hình che kín cửa sổ trình duyệt (bấm **Esc** để thu nhỏ). Bấm **Toàn màn hình** hoặc nháy đúp để khung hình chiếm cả màn hình máy.

Trên macOS, trình duyệt cần quyền ghi màn hình: **Cài đặt hệ thống → Quyền riêng tư & Bảo mật → Ghi màn hình & âm thanh hệ thống**.

Chrome mới trên macOS không tự liệt kê màn hình trong thẻ **Entire Screen**. Thẻ đó có nút **Choose a screen** để chuyển sang bộ chọn của macOS: di chuột sang màn hình muốn xem rồi bấm vào nó. Nếu không chọn được, mở `chrome://flags/#use-sc-content-sharing-picker`, chuyển sang **Disabled** rồi bấm **Relaunch**. Khi đó Chrome liệt kê thẳng **Screen 1**, **Screen 2**… để bấm chọn.

## Chạy trên máy với server.py (macOS)

Dùng cách này khi hộp thoại của trình duyệt không liệt kê màn hình bạn cần, thường là màn hình mở rộng:

```bash
git clone https://github.com/huuhuybn/screen-preview.git
cd screen-preview
python3 server.py
```

Sau đó mở http://localhost:8765 và bấm **Xem qua server** ở màn hình muốn xem.

- server.py đọc danh sách màn hình trực tiếp từ macOS nên xem được mọi màn hình.
- Lần chạy đầu, server tự biên dịch `capture.swift` (cần Command Line Tools: `xcode-select --install`) để đạt tới 60 khung/giây. Nếu không biên dịch được thì chỉ được khoảng 5–8 khung/giây.
- Server chỉ nghe trên 127.0.0.1, nên máy khác trong mạng không xem được màn hình của bạn.

## Các file

| File | Vai trò |
| --- | --- |
| `index.html`, `app.js` | Trang web. Chạy được trên GitHub Pages, không cần server |
| `server.py` | Server nhỏ cho macOS: liệt kê màn hình và phát hình qua `/stream/<n>` |
| `capture.swift` | Bộ chụp màn hình nhanh dùng ScreenCaptureKit, server.py tự biên dịch và gọi |
