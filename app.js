'use strict';

const $ = (selector) => document.querySelector(selector);

const els = {
  envNote: $('#env-note'),
  detectBtn: $('#btn-detect'),
  viewAllBtn: $('#btn-view-all'),
  screenCount: $('#screen-count'),
  detectNote: $('#detect-note'),
  layout: $('#layout'),
  screenList: $('#screen-list'),
  captureBtn: $('#btn-capture'),
  stopAllBtn: $('#btn-stop-all'),
  captureNote: $('#capture-note'),
  fpsSelect: $('#fps-select'),
  previews: $('#previews'),
  empty: $('#empty'),
};

const support = {
  // Window Management API (Chrome/Edge): liệt kê tất cả màn hình
  windowManagement: 'getScreenDetails' in window,
  // Screen Capture API: xem trực tiếp qua hộp thoại của trình duyệt
  displayMedia: !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia),
  pip: 'pictureInPictureEnabled' in document && document.pictureInPictureEnabled,
};

// server.py: đọc màn hình trực tiếp từ macOS, không cần hộp thoại của trình duyệt
const HELPER_POLL_MS = 3000;
// server.py chỉ nghe trên 127.0.0.1, nên ở nơi khác (GitHub Pages...) khỏi hỏi server để không bị lỗi 404
const MAYBE_HELPER = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const FPS_STORAGE_KEY = 'screen-preview-fps';
const helper = { available: false, fast: false, signature: '', displays: [] };
let streamFps = Number(localStorage.getItem(FPS_STORAGE_KEY)) || 30;

let screenDetails = null;
let lastRender = null;
const watchedScreens = new WeakSet();
const activeTiles = new Map(); // tile element -> hàm dừng
const helperTiles = new Map(); // số thứ tự màn hình (server.py) -> { tile, start }
let maximizedStage = null; // khung hình đang phóng kín cửa sổ trình duyệt

/* ------------------------------------------------------------------ */
/* Tiện ích                                                            */
/* ------------------------------------------------------------------ */

function setNote(target, text, kind = '') {
  target.textContent = text || '';
  target.className = 'note' + (kind ? ' ' + kind : '');
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, onClick, extraClass = '') {
  const b = el('button', ('btn ' + extraClass).trim(), text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function downloadUrl(href, filename) {
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.click();
}

/* ------------------------------------------------------------------ */
/* Liệt kê màn hình                                                    */
/* ------------------------------------------------------------------ */

// Khi không có server.py lẫn Window Management API: chỉ đọc được màn hình chứa cửa sổ này.
function currentScreenFallback() {
  const s = window.screen;
  return {
    label: 'Màn hình hiện tại',
    left: 0,
    top: 0,
    width: s.width,
    height: s.height,
    availWidth: s.availWidth,
    availHeight: s.availHeight,
    devicePixelRatio: window.devicePixelRatio || 1,
    colorDepth: s.colorDepth,
  };
}

function fromHelper(d) {
  return {
    helperIndex: d.index,
    label: d.name,
    left: d.bounds.x,
    top: d.bounds.y,
    width: d.bounds.width,
    height: d.bounds.height,
    devicePixelRatio: d.pixels.width / d.bounds.width,
    refreshRate: d.refreshRate,
    isPrimary: d.main,
    isInternal: d.builtin,
  };
}

// Màn hình nào đang chứa cửa sổ trình duyệt (theo toạ độ giữa cửa sổ)
function screenContainingWindow(screens) {
  const x = window.screenX + window.outerWidth / 2;
  const y = window.screenY + window.outerHeight / 2;
  return screens.find((s) => x >= s.left && x < s.left + s.width && y >= s.top && y < s.top + s.height) || null;
}

function screenName(s, index) {
  if (s.label) return s.label;
  if (s.isInternal) return 'Màn hình tích hợp';
  return `Màn hình ${index + 1}`;
}

async function windowManagementPermission() {
  if (!navigator.permissions || !navigator.permissions.query) return 'unknown';
  // Tên quyền mới là 'window-management', bản Chrome cũ dùng 'window-placement'
  for (const name of ['window-management', 'window-placement']) {
    try {
      return (await navigator.permissions.query({ name })).state;
    } catch {
      /* tên quyền này chưa được hỗ trợ, thử tên tiếp theo */
    }
  }
  return 'unknown';
}

/* --- Nguồn 1: server.py --- */

async function fetchHelperDisplays() {
  const res = await fetch('/api/displays', { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data.displays)) throw new Error('Dữ liệu không hợp lệ');
  helper.fast = !!data.fastCapture;
  return data.displays;
}

async function refreshHelper(force = false) {
  try {
    const displays = await fetchHelperDisplays();
    const screens = displays.map(fromHelper);
    const current = screenContainingWindow(screens);
    const signature = JSON.stringify(displays) + (current ? current.helperIndex : '');
    if (!force && signature === helper.signature) return; // không đổi gì, khỏi vẽ lại
    helper.signature = signature;
    helper.displays = displays;
    renderScreens(screens, current);
    els.viewAllBtn.hidden = screens.length === 0;
    setNote(els.detectNote, 'Danh sách đọc trực tiếp từ macOS qua server.py và tự cập nhật khi bạn cắm/rút màn hình.');
  } catch (err) {
    setNote(els.detectNote, `Mất kết nối tới server.py (${err.message}). Kiểm tra server còn chạy không.`, 'error');
  }
}

/* --- Nguồn 2: Window Management API của trình duyệt --- */

async function detectScreens() {
  if (helper.available) return refreshHelper(true);
  if (!support.windowManagement) return;

  els.detectBtn.disabled = true;
  try {
    if (!screenDetails) {
      screenDetails = await window.getScreenDetails();
      // Tự cập nhật khi cắm/rút màn hình hoặc kéo cửa sổ sang màn hình khác
      screenDetails.addEventListener('screenschange', renderFromDetails);
      screenDetails.addEventListener('currentscreenchange', renderFromDetails);
    }
    renderFromDetails();
    setNote(els.detectNote, 'Danh sách tự cập nhật khi bạn cắm/rút màn hình, đổi độ phân giải hoặc kéo cửa sổ sang màn hình khác.');
    els.detectBtn.textContent = 'Quét lại';
  } catch (err) {
    renderScreens([currentScreenFallback()], null);
    if (err.name === 'NotAllowedError') {
      setNote(
        els.detectNote,
        'Quyền "Quản lý cửa sổ" đang bị chặn nên chỉ thấy được màn hình hiện tại. Bấm biểu tượng bên trái thanh địa chỉ để cho phép lại, rồi bấm "Quét màn hình".',
        'error'
      );
    } else {
      setNote(els.detectNote, `Không đọc được danh sách màn hình: ${err.message}`, 'error');
    }
  } finally {
    els.detectBtn.disabled = false;
  }
}

function renderFromDetails() {
  const screens = [...screenDetails.screens].sort((a, b) => a.left - b.left || a.top - b.top);
  for (const s of screens) {
    if (!watchedScreens.has(s)) {
      watchedScreens.add(s);
      s.addEventListener('change', renderFromDetails); // đổi độ phân giải, xoay màn hình...
    }
  }
  renderScreens(screens, screenDetails.currentScreen);
}

/* --- Vẽ --- */

function renderScreens(screens, current) {
  // Ở chế độ dự phòng chỉ có 1 màn hình và đó chính là màn hình hiện tại
  if (!current && screens.length === 1 && !helper.available) current = screens[0];
  lastRender = [screens, current];

  els.screenCount.textContent = screens.length;
  renderLayout(screens, current);
  els.screenList.replaceChildren(...screens.map((s, i) => screenCard(s, i, s === current)));
}

function renderLayout(screens, current) {
  if (screens.length < 2) {
    els.layout.hidden = true;
    return;
  }
  els.layout.hidden = false;

  const minX = Math.min(...screens.map((s) => s.left));
  const minY = Math.min(...screens.map((s) => s.top));
  const maxX = Math.max(...screens.map((s) => s.left + s.width));
  const maxY = Math.max(...screens.map((s) => s.top + s.height));

  const pad = 16;
  const boxW = els.layout.clientWidth - pad * 2;
  const boxH = els.layout.clientHeight - pad * 2;
  const scale = Math.min(boxW / (maxX - minX), boxH / (maxY - minY));
  const offsetX = pad + (boxW - (maxX - minX) * scale) / 2;
  const offsetY = pad + (boxH - (maxY - minY) * scale) / 2;
  const gap = 3; // khoảng hở nhỏ để các màn hình sát nhau không dính vào nhau

  els.layout.replaceChildren(
    ...screens.map((s, i) => {
      const box = el('div', 'layout-screen');
      if (s.isPrimary) box.classList.add('primary');
      if (s === current) box.classList.add('current');
      Object.assign(box.style, {
        left: `${offsetX + (s.left - minX) * scale}px`,
        top: `${offsetY + (s.top - minY) * scale}px`,
        width: `${Math.max(s.width * scale - gap, 8)}px`,
        height: `${Math.max(s.height * scale - gap, 8)}px`,
      });
      box.title = `${screenName(s, i)} — ${s.width}×${s.height} tại (${s.left}, ${s.top})`;
      box.append(el('b', '', screenName(s, i)), el('span', '', `${s.width}×${s.height}`));
      if (s.helperIndex) {
        box.classList.add('clickable');
        box.title += ' — bấm để xem trực tiếp';
        box.addEventListener('click', () => addHelperPreview(s));
      }
      return box;
    })
  );
}

function screenCard(s, index, isCurrent) {
  const dpr = s.devicePixelRatio || 1;
  const card = el('article', 'screen-card');

  const title = el('h3');
  title.append(el('span', '', screenName(s, index)));
  if (s.isPrimary) title.append(el('span', 'tag primary', 'Chính'));
  if (s.isInternal === true) title.append(el('span', 'tag', 'Tích hợp'));
  if (s.isInternal === false) title.append(el('span', 'tag', 'Gắn ngoài'));
  if (isCurrent) title.append(el('span', 'tag current', 'Đang mở trang này'));

  const rows = [
    ['Độ phân giải', `${s.width} × ${s.height}`],
    ['Pixel thực', `${Math.round(s.width * dpr)} × ${Math.round(s.height * dpr)}`],
    ['Vùng khả dụng', s.availWidth && `${s.availWidth} × ${s.availHeight}`],
    ['Tỉ lệ điểm ảnh', `${+dpr.toFixed(2)}x`],
    ['Tần số quét', s.refreshRate && `${+s.refreshRate.toFixed(2)} Hz`],
    ['Vị trí', `(${s.left}, ${s.top})`],
    ['Độ sâu màu', s.colorDepth && `${s.colorDepth}-bit`],
    ['Hướng', s.height > s.width ? 'Dọc' : 'Ngang'],
  ];

  const dl = el('dl');
  for (const [label, value] of rows) {
    if (value) dl.append(el('dt', '', label), el('dd', '', value));
  }
  card.append(title, dl);

  if (s.helperIndex) {
    const actions = el('div', 'card-actions');
    actions.append(button('Xem qua server', () => addHelperPreview(s), 'small'));
    card.append(actions);
  }
  return card;
}

/* ------------------------------------------------------------------ */
/* Khung xem trực tiếp                                                 */
/* ------------------------------------------------------------------ */

function buildTile(title, media) {
  const tile = el('article', 'tile');

  const stage = el('div', 'tile-video');
  // Thanh nút chỉ hiện khi khung đang phóng kín cửa sổ
  const bar = el('div', 'stage-bar');
  bar.append(
    button('Toàn màn hình', () => toggleFullscreen(stage), 'small'),
    button('Thu nhỏ (Esc)', () => toggleMaximize(stage), 'small')
  );
  bar.addEventListener('dblclick', (e) => e.stopPropagation());
  stage.append(media, el('span', 'live', '● TRỰC TIẾP'), bar);
  stage.addEventListener('dblclick', () => toggleFullscreen(stage));

  const titleEl = el('div', 'tile-title', title);
  titleEl.title = title;
  const meta = el('div', 'tile-meta');
  const info = el('div', 'tile-info');
  info.append(titleEl, meta);

  const actions = el('div', 'tile-actions');
  tile.append(stage, info, actions);
  const setTitle = (text) => {
    titleEl.textContent = text;
    titleEl.title = text;
  };
  return { tile, stage, meta, actions, setTitle };
}

function registerTile(tile, stop) {
  els.previews.append(tile);
  activeTiles.set(tile, stop);
  updatePreviewState();
  tile.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function unregisterTile(tile) {
  if (maximizedStage && tile.contains(maximizedStage)) toggleMaximize(maximizedStage);
  tile.remove();
  activeTiles.delete(tile);
  updatePreviewState();
}

function updatePreviewState() {
  els.empty.hidden = activeTiles.size > 0;
  els.stopAllBtn.hidden = activeTiles.size < 2;
}

/* --- Cách 1: qua server.py (xem được mọi màn hình, kể cả màn hình mở rộng) --- */

function addHelperPreview(screen) {
  setNote(els.captureNote, '');
  const index = screen.helperIndex;

  // Màn hình này đang được xem rồi: chỉ cuộn tới khung đó thay vì mở thêm
  const existing = helperTiles.get(index);
  if (existing) {
    existing.tile.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    existing.tile.classList.remove('flash');
    void existing.tile.offsetWidth; // chạy lại hiệu ứng nháy
    existing.tile.classList.add('flash');
    return;
  }

  const img = el('img');
  img.alt = `Hình trực tiếp của ${screen.label}`;
  const { tile, stage, meta, actions } = buildTile(screen.label, img);

  const pxW = Math.round(screen.width * screen.devicePixelRatio);
  const pxH = Math.round(screen.height * screen.devicePixelRatio);

  let stopped = false;
  // Mở (lại) luồng hình với số khung/giây đang chọn
  const start = () => {
    meta.classList.remove('error');
    meta.textContent = helper.fast
      ? `${pxW} × ${pxH} · tối đa ${streamFps} khung/giây`
      : `${pxW} × ${pxH} · khoảng 5–8 khung/giây (server chưa có bộ chụp nhanh)`;
    img.src = `/stream/${index}?fps=${streamFps}&t=${Date.now()}`;
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    img.src = ''; // huỷ kết nối luồng hình để server ngừng chụp
    helperTiles.delete(index);
    unregisterTile(tile);
  };
  img.addEventListener('error', () => {
    if (stopped || !img.getAttribute('src')) return;
    meta.textContent = 'Mất hình: server.py đã dừng hoặc chưa có quyền Ghi màn hình.';
    meta.classList.add('error');
  });
  start();

  actions.append(
    button('Chụp ảnh', () => downloadUrl(`/snapshot/${index}`, `chup-man-hinh-${index}-${timestamp()}.png`)),
    button('Phóng to', () => toggleMaximize(stage)),
    button('Toàn màn hình', () => toggleFullscreen(stage)),
    button('Dừng', stop, 'danger')
  );
  helperTiles.set(index, { tile, start });
  registerTile(tile, stop);
}

function setStreamFps(value) {
  streamFps = Number(value) || 30;
  localStorage.setItem(FPS_STORAGE_KEY, String(streamFps));
  helperTiles.forEach(({ start }) => start()); // áp dụng ngay cho các khung đang xem
}

/* --- Cách 2: qua hộp thoại chọn màn hình của trình duyệt --- */

const SURFACE_NAMES = {
  monitor: 'Toàn bộ màn hình',
  window: 'Cửa sổ',
  browser: 'Tab trình duyệt',
};

// Chrome mới trên macOS không tự liệt kê màn hình trong thẻ "Entire Screen" mà chuyển sang bộ chọn của macOS
const IS_MAC = /mac/i.test(navigator.userAgentData?.platform || navigator.platform || '');
const MAC_PICKER_HINT =
  'Trong hộp thoại, mở thẻ "Entire Screen" (Toàn bộ màn hình) và bấm "Choose a screen". macOS làm tối các màn hình: di chuột sang màn hình muốn xem rồi bấm vào màn hình đó. Bấm Esc hoặc bấm ra ngoài là huỷ.';

// Cách chắc chắn nhất: tắt bộ chọn của macOS để Chrome tự liệt kê các màn hình (Screen 1, Screen 2...)
const MAC_PICKER_OFF =
  'Vẫn không chọn được thì tắt bộ chọn của macOS: mở chrome://flags/#use-sc-content-sharing-picker, chuyển mục "Use ScreenCaptureKit picker for stream selection" sang Disabled rồi bấm Relaunch. Sau đó thẻ "Entire Screen" liệt kê thẳng Screen 1, Screen 2... để bấm chọn.';

async function addPickerPreview() {
  setNote(els.captureNote, IS_MAC ? MAC_PICKER_HINT : '');
  try {
    // Trình duyệt tự truyền hình vào thẻ <video>, xin tới 60 khung/giây cho mượt.
    // displaySurface: 'monitor' để hộp thoại mở sẵn ở thẻ chọn cả màn hình.
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 60 }, displaySurface: 'monitor' },
      audio: false,
    });
    setNote(els.captureNote, '');
    createStreamTile(stream);
  } catch (err) {
    // Ghi kèm lỗi gốc của trình duyệt để biết chính xác chuyện gì xảy ra
    const detail = ` (lỗi của trình duyệt: ${err.name}: ${err.message})`;
    if (err.name === 'NotAllowedError' && /system/i.test(err.message)) {
      setNote(
        els.captureNote,
        'macOS chưa cho trình duyệt ghi màn hình. Bật quyền trong Cài đặt hệ thống → Quyền riêng tư & Bảo mật → Ghi màn hình & âm thanh hệ thống, rồi mở lại trình duyệt.' + detail,
        'error'
      );
    } else if (err.name === 'NotAllowedError') {
      const howTo = IS_MAC
        ? ' ' + MAC_PICKER_HINT + ' ' + MAC_PICKER_OFF
        : '';
      setNote(els.captureNote, 'Chưa chọn được màn hình nào.' + howTo + detail, 'warn');
    } else if (err.name === 'InvalidStateError') {
      setNote(els.captureNote, 'Trình duyệt chỉ mở hộp thoại khi cửa sổ trang đang được chọn. Bấm vào trang rồi thử lại.' + detail, 'warn');
    } else {
      setNote(
        els.captureNote,
        'Không bắt đầu xem được màn hình đã chọn. Nếu là màn hình gắn ngoài, kiểm tra màn hình còn kết nối và đang bật, rồi thử lại.' + detail,
        'error'
      );
    }
  }
}

// Chrome chỉ đặt nhãn kiểu "screen:2:0" (2 là mã màn hình của macOS), nên tự tìm tên màn hình đã chọn.
// width/height lấy từ video: lúc vừa chọn, getSettings() của Chrome còn báo kích thước tạm, chưa đúng.
function pickedScreenName(track, width, height) {
  const { displaySurface } = track.getSettings();
  if (displaySurface !== 'monitor') return track.label || SURFACE_NAMES[displaySurface] || 'Màn hình';

  // Có server.py: mã màn hình trong nhãn trùng với mã macOS mà server trả về
  const id = /^screen:(\d+):/.exec(track.label || '')?.[1];
  const byId = id && helper.displays.find((d) => String(d.id) === id);
  if (byId) return byId.name;

  // Không có server: so kích thước hình nhận được với danh sách màn hình của Window Management API
  if (screenDetails && width && height) {
    const screens = [...screenDetails.screens];
    const matches = screens.filter((s) => {
      const dpr = s.devicePixelRatio || 1;
      return (
        (s.width === width && s.height === height) ||
        (Math.round(s.width * dpr) === width && Math.round(s.height * dpr) === height)
      );
    });
    if (matches.length === 1) return screenName(matches[0], screens.indexOf(matches[0]));
  }
  return SURFACE_NAMES.monitor;
}

function createStreamTile(stream) {
  const track = stream.getVideoTracks()[0];
  const surface = track.getSettings().displaySurface;

  const video = el('video');
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;

  const { tile, stage, meta, actions, setTitle } = buildTile(pickedScreenName(track), video);

  let stopped = false;
  let fps = null;
  const updateMeta = () => {
    const parts = [SURFACE_NAMES[surface] || 'Màn hình'];
    if (video.videoWidth) parts.push(`${video.videoWidth} × ${video.videoHeight}`);
    if (fps !== null) parts.push(`${fps} khung/giây`);
    meta.textContent = parts.join(' · ');
  };
  const updateInfo = () => {
    updateMeta();
    if (video.videoWidth) setTitle(pickedScreenName(track, video.videoWidth, video.videoHeight));
  };
  updateMeta();
  video.addEventListener('loadedmetadata', updateInfo);
  video.addEventListener('resize', updateInfo);

  // Đếm số khung hình thật sự nhận được mỗi giây (màn hình đứng yên thì không có khung mới)
  let frames = 0;
  const countFrame = () => {
    frames++;
    if (!stopped) video.requestVideoFrameCallback(countFrame);
  };
  if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(countFrame);
  const fpsTimer = setInterval(() => {
    fps = frames;
    frames = 0;
    updateMeta();
  }, 1000);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(fpsTimer);
    stream.getTracks().forEach((t) => t.stop());
    if (document.pictureInPictureElement === video) document.exitPictureInPicture().catch(() => {});
    unregisterTile(tile);
  };
  // Người dùng bấm "Dừng chia sẻ" trên thanh của trình duyệt / hệ điều hành
  track.addEventListener('ended', stop);

  actions.append(
    ...[
      button('Chụp ảnh', () => snapshotVideo(video)),
      support.pip && button('Cửa sổ nổi', () => togglePip(video)),
      button('Phóng to', () => toggleMaximize(stage)),
      button('Toàn màn hình', () => toggleFullscreen(stage)),
      button('Dừng', stop, 'danger'),
    ].filter(Boolean)
  );
  registerTile(tile, stop);
}

function snapshotVideo(video) {
  if (!video.videoWidth) {
    setNote(els.captureNote, 'Khung hình chưa sẵn sàng, thử lại sau giây lát.', 'warn');
    return;
  }
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  canvas.toBlob((blob) => {
    if (!blob) return;
    const href = URL.createObjectURL(blob);
    downloadUrl(href, `chup-man-hinh-${timestamp()}.png`);
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }, 'image/png');
}

// Phóng khung hình kín cửa sổ trình duyệt (khác "Toàn màn hình": không chiếm cả màn hình máy)
function toggleMaximize(stage) {
  const previous = maximizedStage;
  if (previous) previous.classList.remove('maximized');
  maximizedStage = previous === stage ? null : stage;
  if (maximizedStage) maximizedStage.classList.add('maximized');
  document.body.classList.toggle('has-maximized', !!maximizedStage);
}

function toggleFullscreen(target) {
  const current = document.fullscreenElement || document.webkitFullscreenElement;
  if (current) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    return Promise.resolve(exit.call(document)).catch(() => {});
  }
  const request = target.requestFullscreen || target.webkitRequestFullscreen;
  if (request) return Promise.resolve(request.call(target)).catch(() => {});
}

async function togglePip(video) {
  try {
    if (document.pictureInPictureElement === video) {
      await document.exitPictureInPicture();
    } else {
      await video.requestPictureInPicture();
    }
  } catch (err) {
    setNote(els.captureNote, `Không mở được cửa sổ nổi: ${err.message}`, 'error');
  }
}

/* ------------------------------------------------------------------ */
/* Khởi động                                                           */
/* ------------------------------------------------------------------ */

async function initHelper() {
  if (!MAYBE_HELPER) return false;
  try {
    helper.displays = await fetchHelperDisplays();
  } catch {
    return false;
  }
  helper.available = true;
  document.body.classList.add('has-helper');
  if (helper.fast) {
    if (![...els.fpsSelect.options].some((o) => Number(o.value) === streamFps)) streamFps = 30;
    els.fpsSelect.value = String(streamFps);
  } else {
    els.fpsSelect.closest('label').hidden = true;
    setNote(
      els.captureNote,
      'server.py chưa biên dịch được bộ chụp nhanh nên chỉ xem được khoảng 5–8 khung/giây. Cài Command Line Tools (xcode-select --install) rồi chạy lại server.py.',
      'warn'
    );
  }
  els.detectBtn.textContent = 'Quét lại';
  await refreshHelper(true);
  setInterval(refreshHelper, HELPER_POLL_MS);
  return true;
}

async function initBrowserOnly() {
  // Luôn hiển thị ngay màn hình hiện tại, sau đó mới thử lấy đủ danh sách
  renderScreens([currentScreenFallback()], null);
  const serverHint = ' Muốn xem được mọi màn hình (kể cả khi hộp thoại của trình duyệt không liệt kê màn hình mở rộng), hãy chạy "python3 server.py" rồi mở http://localhost:8765.';

  if (!support.windowManagement) {
    els.detectBtn.disabled = true;
    setNote(
      els.detectNote,
      'Trình duyệt này không hỗ trợ Window Management API nên chỉ thấy màn hình đang chứa cửa sổ này.' + serverHint,
      'warn'
    );
    return;
  }

  if ((await windowManagementPermission()) === 'granted') {
    detectScreens();
  } else {
    setNote(
      els.detectNote,
      'Đang hiển thị màn hình chứa cửa sổ này. Bấm "Quét màn hình" và cho phép quyền "Quản lý cửa sổ" để thấy tất cả màn hình.' + serverHint
    );
  }
}

async function init() {
  els.detectBtn.addEventListener('click', detectScreens);
  els.viewAllBtn.addEventListener('click', () => helper.displays.map(fromHelper).forEach(addHelperPreview));
  els.captureBtn.addEventListener('click', addPickerPreview);
  els.fpsSelect.addEventListener('change', () => setStreamFps(els.fpsSelect.value));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && maximizedStage && !document.fullscreenElement) toggleMaximize(maximizedStage);
  });
  els.stopAllBtn.addEventListener('click', () => [...activeTiles.values()].forEach((stop) => stop()));
  window.addEventListener('resize', () => {
    if (lastRender) renderLayout(...lastRender);
  });

  if (!window.isSecureContext) {
    setNote(els.envNote, 'Trang đang không chạy trong ngữ cảnh an toàn. Hãy mở qua http://localhost hoặc https:// để dùng được các chức năng màn hình.', 'error');
  }

  if (!support.displayMedia) {
    els.captureBtn.disabled = true;
  }

  if (!(await initHelper())) await initBrowserOnly();
}

init();
