import * as db from './db.js';
import { detectDocument } from './detect.js';

const $ = (s) => document.querySelector(s);
const FULL = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }];
const MODES = { scan: 'B&W', color: 'Color', original: 'Original' };
const MODE_LABEL = { scan: 'B&W scan', color: 'Color', original: 'Original' };
const SETTINGS_KEY = 'docscan.settings';
const settings = Object.assign(
  { theme: 'light', mode: 'scan', pageSize: 'a4', quality: 0.85, autoCapture: false, reviewCorners: true },
  safeJSON(localStorage.getItem(SETTINGS_KEY)),
);
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

// ---------- theme (light by default; index.html applies it before first paint too) ----------
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#0f1115' : '#ffffff');
}
darkQuery.addEventListener?.('change', () => { if (settings.theme === 'system') applyTheme(); });

const state = { pages: [], docs: [], selecting: false, selected: [], tab: 'pages', view: 'home' };
const thumbUrls = new Map();

function safeJSON(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
let lastId = 0;
function uid() { const t = Math.max(Date.now(), lastId + 1); lastId = t; return t.toString(36) + Math.random().toString(36).slice(2, 6); }
let createdSeq = 0;
function nextCreated() { createdSeq = Math.max(Date.now(), createdSeq + 1); return createdSeq; }

// ---------- UI helpers ----------
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  if (t.showPopover) {
    // Re-open so it sits above any dialog that opened since (popovers live in the top layer).
    try { if (t.matches(':popover-open')) t.hidePopover(); t.showPopover(); } catch { /* ignore */ }
  }
  requestAnimationFrame(() => t.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.classList.remove('show');
    toastTimer = setTimeout(() => { try { t.hidePopover?.(); } catch { /* ignore */ } }, 300);
  }, ms);
}
// Dev timing overlay (?perf): how long each view takes from the tap to the frame that shows it.
const PERF = /[?&]perf\b/.test(location.search);
const perfT = new Map(), perfLog = [];
function perfStart(name, t0 = performance.now()) { if (PERF) perfT.set(name, t0); }
function perfEnd(name) {
  if (!PERF || !perfT.has(name)) return;
  const t0 = perfT.get(name);
  perfT.delete(name);
  requestAnimationFrame(() => requestAnimationFrame(() => { // after the frame is painted
    perfLog.unshift(`${name}: ${Math.round(performance.now() - t0)} ms`);
    perfLog.length = Math.min(perfLog.length, 8);
    let el = $('#perf');
    if (!el) {
      el = document.createElement('pre');
      el.id = 'perf';
      el.style.cssText = 'position:fixed;right:4px;top:42%;z-index:99;margin:0;padding:4px 6px;font:11px/1.35 ui-monospace,monospace;background:#000c;color:#7f7;border-radius:6px;pointer-events:none';
      document.body.append(el);
    }
    el.textContent = perfLog.join('\n');
    console.log('[perf]', perfLog[0]);
    // ?perf&bench: reload 10 times and show the median launch time.
    if (name === 'Launch' && /[?&]bench\b/.test(location.search)) {
      const runs = JSON.parse(sessionStorage.getItem('bench') || '[]');
      runs.push(Math.round(performance.now() - t0));
      sessionStorage.setItem('bench', JSON.stringify(runs));
      if (runs.length < 10) setTimeout(() => location.reload(), 400);
      else {
        sessionStorage.removeItem('bench');
        const s = runs.slice().sort((a, b) => a - b);
        el.textContent = `Launch median ${s[5]} ms\n[${runs.join(', ')}]`;
      }
    }
  }));
}
function busy(text) {
  $('#busyText').textContent = text || '';
  $('#busy').hidden = !text;
}
const newCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
function toBlob(canvas, type, q) {
  return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode image (out of memory?)'))), type, q));
}
function fmtSize(b) { return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; }
function fmtDate(t) { return new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); }
function defaultName() {
  const d = new Date(), p = (v) => String(v).padStart(2, '0');
  return `Scan ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}`;
}
function fileName(name) { return (name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'scan') + '.pdf'; }

// ---------- views & history (so the Android/browser back button works) ----------
function openView(name, replace) { history[replace ? 'replaceState' : 'pushState']({ view: name }, ''); setView(name); }
function closeView() { if (history.state?.view && history.state.view !== 'home') history.back(); else setView('home'); }
window.addEventListener('popstate', (e) => setView(e.state?.view || 'home'));
function setView(name) {
  const prev = state.view;
  if (prev === name) return;
  state.view = name;
  if (prev === 'camera') stopCamera();
  if (prev === 'editor') closeEditor();
  if (prev === 'viewer') closeViewer();
  $('#camera').hidden = name !== 'camera';
  $('#editor').hidden = name !== 'editor';
  $('#viewer').hidden = name !== 'viewer';
  if (name === 'camera') startCamera();
}

// ---------- image processing pipeline ----------
let worker, wseq = 0;
const wpending = new Map();
function getWorker() {
  if (worker !== undefined) return worker;
  try {
    worker = new Worker('./worker.js', { type: 'module' });
    worker.onmessage = (e) => {
      const p = wpending.get(e.data.id);
      wpending.delete(e.data.id);
      if (!p) return;
      e.data.error ? p.reject(new Error(e.data.error)) : p.resolve(e.data);
    };
    worker.onerror = () => {
      worker = null;
      for (const p of wpending.values()) p.reject(new Error('worker-failed'));
      wpending.clear();
    };
  } catch { worker = null; }
  return worker;
}
async function processPixels(job) {
  const w = getWorker();
  if (w) {
    const copy = job.data.slice(0); // keep a copy in case the worker can't start
    try {
      return await new Promise((resolve, reject) => {
        const id = ++wseq;
        wpending.set(id, { resolve, reject });
        w.postMessage({ id, ...job }, [job.data]);
      });
    } catch (e) {
      if (e.message !== 'worker-failed') throw e;
      job.data = copy;
    }
  }
  const { processImage } = await import('./process.js');
  return processImage(job);
}

async function loadImage(blob) {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.src = url;
  try { await img.decode(); } catch { URL.revokeObjectURL(url); throw new Error('Could not read this image.'); }
  return { img, done: () => URL.revokeObjectURL(url) };
}
function drawToData(src, sw, sh, maxSide) {
  const s = Math.min(1, maxSide / Math.max(sw, sh), Math.sqrt(16e6 / (sw * sh)));
  const w = Math.max(1, Math.round(sw * s)), h = Math.max(1, Math.round(sh * s));
  const c = newCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h);
  c.width = c.height = 0;
  return d;
}
function detectOn(src, w, h) {
  const d = drawToData(src, w, h, 480);
  return detectDocument(d.data, d.width, d.height)?.quad || null;
}
const detectOnImage = (img) => detectOn(img, img.naturalWidth, img.naturalHeight);

// Produce the output JPEG + thumbnail for a page with given settings.
async function renderOutput(page, img) {
  const full = drawToData(img, img.naturalWidth, img.naturalHeight, 4096);
  const quad = page.mode !== 'original' && page.quad ? page.quad.map((p) => ({ x: p.x * full.width, y: p.y * full.height })) : null;
  const r = await processPixels({ data: full.data.buffer, w: full.width, h: full.height, quad, mode: page.mode, rotation: page.rotation || 0 });
  const c = newCanvas(r.w, r.h);
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.data), r.w, r.h), 0, 0);
  const q = page.mode === 'scan' ? Math.min(settings.quality, 0.85) : settings.quality;
  const out = await toBlob(c, 'image/jpeg', q);
  const ts = Math.min(1, 360 / Math.max(r.w, r.h));
  const tc = newCanvas(Math.round(r.w * ts), Math.round(r.h * ts));
  tc.getContext('2d').drawImage(c, 0, 0, tc.width, tc.height);
  const thumb = await toBlob(tc, 'image/jpeg', 0.72);
  c.width = c.height = tc.width = tc.height = 0;
  return { out, thumb, outW: r.w, outH: r.h };
}

// A ~1600px copy of the original, so the editor opens instantly instead of decoding 12 MP.
async function makePreview(img) {
  const s = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
  const c = newCanvas(Math.round(img.naturalWidth * s), Math.round(img.naturalHeight * s));
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  const b = await toBlob(c, 'image/jpeg', 0.85);
  c.width = c.height = 0;
  return b;
}
async function getPreview(page) {
  let prev = await db.get('blobs', page.id + '/prev');
  if (prev) return prev;
  const orig = await db.get('blobs', page.id + '/orig'); // older photos: build it once
  const { img, done } = await loadImage(orig);
  try { prev = await makePreview(img); } finally { done(); }
  await db.put('blobs', prev, page.id + '/prev');
  return prev;
}
const prevCache = new Map();
function prefetchEditor(id) {
  const p = state.pages.find((x) => x.id === id);
  if (!p || prevCache.has(id)) return;
  const pr = getPreview(p).catch(() => null);
  prevCache.set(id, pr);
  if (prevCache.size > 6) prevCache.delete(prevCache.keys().next().value);
}

// Re-render a page in the background after an edit; the old image stays visible meanwhile.
function rerenderPage(page, ready) {
  page.rendering = true;
  updateTile(page);
  return enqueue(async () => {
    let r = ready;
    if (!r) {
      const orig = await db.get('blobs', page.id + '/orig');
      const { img, done } = await loadImage(orig);
      try { r = await renderOutput(page, img); } finally { done(); }
    }
    await db.put('blobs', r.out, page.id + '/out');
    Object.assign(page, { thumb: r.thumb, outW: r.outW, outH: r.outH, rendering: false });
    await db.put('pages', page);
    copyToFolder(page, r.out);
  }).catch((e) => { page.rendering = false; toast('Could not update photo: ' + e.message); })
    .finally(() => {
      updateTile(page);
      if (state.view === 'viewer' && vw.kind === 'photos' && viewerItems()[vw.idx]?.id === page.id) showViewerPage(vw.idx, true);
    });
}

let chain = Promise.resolve();
function enqueue(fn) { const p = chain.then(fn); chain = p.catch(() => {}); return p; }

async function processPage(page) {
  const orig = await db.get('blobs', page.id + '/orig');
  if (!orig) { await removePages([page.id]); return; }
  const { img, done } = await loadImage(orig);
  try {
    if (page.quad === undefined) {
      page.detected = detectOnImage(img) || page.hint || null;
      page.quad = page.detected;
    }
    delete page.hint;
    page.w = img.naturalWidth;
    page.h = img.naturalHeight;
    const r = await renderOutput(page, img);
    await db.put('blobs', r.out, page.id + '/out');
    await db.put('blobs', await makePreview(img), page.id + '/prev');
    Object.assign(page, { thumb: r.thumb, outW: r.outW, outH: r.outH, pending: false, error: undefined });
    await db.put('pages', page);
    await copyToFolder(page, r.out, orig);
  } finally { done(); }
}

async function addPhoto(blob, { hint, quad } = {}) {
  const page = { id: uid(), created: nextCreated(), mode: settings.mode, rotation: 0, pending: true };
  if (quad) page.quad = quad; // corners the user confirmed: skip auto-detection
  else if (hint) page.hint = hint;
  await db.put('blobs', blob, page.id + '/orig');
  await db.put('pages', page);
  state.pages.unshift(page);
  renderHome();
  requestPersist();
  enqueue(() => processPage(page))
    .catch((e) => { page.error = e.message || String(e); toast('Processing failed: ' + page.error); })
    .finally(() => { updateTile(page); if (state.view === 'camera') updateCamThumb(page); });
  return page;
}

let persistAsked = false;
function requestPersist() {
  if (persistAsked || !navigator.storage?.persist) return;
  persistAsked = true;
  navigator.storage.persist().catch(() => {});
}

async function removePages(ids) {
  const set = new Set(ids);
  const gone = state.pages.filter((p) => set.has(p.id));
  state.pages = state.pages.filter((p) => !set.has(p.id));
  state.selected = state.selected.filter((id) => !set.has(id));
  for (const id of ids) { const e = thumbUrls.get(id); if (e) URL.revokeObjectURL(e.url); thumbUrls.delete(id); }
  await db.delMany('pages', ids);
  await db.delMany('blobs', ids.flatMap((id) => [id + '/orig', id + '/out', id + '/prev']));
  renderHome();
  removeFromFolder(gone);
}

// ---------- home screen ----------
function thumbUrl(p) {
  if (!p.thumb) return '';
  let e = thumbUrls.get(p.id);
  if (!e || e.blob !== p.thumb) {
    if (e) URL.revokeObjectURL(e.url);
    e = { blob: p.thumb, url: URL.createObjectURL(p.thumb) };
    thumbUrls.set(p.id, e);
  }
  return e.url;
}
function tileEl(p) {
  const b = document.createElement('button');
  b.className = 'tile';
  b.dataset.id = p.id;
  const idx = state.selected.indexOf(p.id);
  if (idx >= 0) b.classList.add('sel');
  let inner = p.thumb ? `<img src="${thumbUrl(p)}" alt="" decoding="async">` : p.error ? `<div class="err">Failed – tap to retry</div>` : '<div class="spin"></div>';
  if (p.rendering && p.thumb) inner += '<div class="redo"><div class="spin"></div></div>';
  inner += `<span class="badge">${MODES[p.mode] || ''}</span>`;
  if (state.selecting) inner += `<span class="check">${idx >= 0 ? idx + 1 : ''}</span>`;
  b.innerHTML = inner;
  return b;
}
function updateTile(p) {
  const el = document.querySelector(`.tile[data-id="${p.id}"]`);
  if (el) el.replaceWith(tileEl(p));
}
function renderHome() {
  const pagesTab = state.tab === 'pages';
  $('#cntPages').textContent = state.pages.length ? `(${state.pages.length})` : '';
  $('#cntDocs').textContent = state.docs.length ? `(${state.docs.length})` : '';
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === state.tab));
  $('#grid').hidden = !pagesTab;
  $('#emptyPages').hidden = !pagesTab || state.pages.length > 0;
  $('#docs').hidden = pagesTab;
  $('#emptyDocs').hidden = pagesTab || state.docs.length > 0;
  if (pagesTab) $('#grid').replaceChildren(...state.pages.map(tileEl));
  else renderDocs();
  const sel = state.selecting && pagesTab;
  $('#barNormal').hidden = sel;
  $('#barSelect').hidden = !sel;
  $('#btnSelectAll').hidden = !sel;
  $('#btnSelectAll').textContent = state.selected.length === state.pages.length && state.pages.length ? 'Select none' : 'Select all';
  $('#btnMakePdf').textContent = state.selected.length ? `Create PDF (${state.selected.length})` : 'Create PDF';
  $('#btnMakePdf').disabled = !state.selected.length;
  $('#btnDelSel').disabled = !state.selected.length;
}
function renderDocs() {
  $('#docs').replaceChildren(...state.docs.map((d) => {
    const li = document.createElement('li');
    li.dataset.id = d.id;
    li.innerHTML = `<button class="open"><span class="ic">PDF</span><span><div class="nm"></div><div class="meta"></div></span></button>` +
      `<button class="more" aria-label="More actions for this PDF"><svg class="i" viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/></svg></button>`;
    li.querySelector('.nm').textContent = d.name;
    li.querySelector('.meta').textContent = `${d.pages} page${d.pages === 1 ? '' : 's'} · ${fmtSize(d.size)} · ${fmtDate(d.created)}`;
    return li;
  }));
}
function setSelecting(on, ids = []) {
  state.selecting = on;
  state.selected = on ? ids.slice() : [];
  renderHome();
}

// ---------- camera ----------
const cam = { stream: null, track: null, timer: 0, quad: null, lastSeen: 0, stableSince: 0, lastShot: 0, autoLock: false, busy: false, session: [], torch: false, imageCapture: null, starting: false };
const video = $('#video'), overlay = $('#overlay');
const small = document.createElement('canvas');
const sctx = small.getContext('2d', { willReadFrequently: true });

async function startCamera() {
  cam.session = [];
  cam.quad = null;
  $('#camCount').hidden = true;
  $('#camThumbImg').hidden = true;
  updateCamButtons();
  $('#camMsg').hidden = true;
  if (!navigator.mediaDevices?.getUserMedia && !/[?&]fakecam\b/.test(location.search)) {
    camError('Camera is not available in this browser. Use Import instead.');
    return;
  }
  if (cam.starting) return;
  cam.starting = true;
  try {
    const stream = /[?&]fakecam\b/.test(location.search) ? (await import('./tools/fakecam.js')).fakeCameraStream() : await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 3072 } },
    });
    if (state.view !== 'camera') { stream.getTracks().forEach((t) => t.stop()); return; }
    cam.stream = stream;
    cam.track = stream.getVideoTracks()[0];
    video.srcObject = stream;
    await video.play().catch(() => {});
    perfEnd('Camera');
    const caps = cam.track.getCapabilities?.() || {};
    $('#camTorch').hidden = !caps.torch;
    cam.imageCapture = null;
    if ('ImageCapture' in window) { try { cam.imageCapture = new ImageCapture(cam.track); } catch { /* ignore */ } }
    loop();
  } catch (e) {
    camError(e.name === 'NotAllowedError'
      ? 'Camera permission was denied. Allow camera access for this site in your browser settings (iOS: Settings › Safari › Camera), then try again.'
      : 'Could not start the camera: ' + (e.message || e.name));
  } finally { cam.starting = false; }
}
function camError(msg) { const m = $('#camMsg'); m.textContent = msg; m.hidden = false; }
function stopCamera() {
  clearTimeout(cam.timer);
  cam.timer = 0;
  cam.stream?.getTracks().forEach((t) => t.stop());
  cam.stream = cam.track = cam.imageCapture = null;
  cam.torch = false;
  exitReview();
  video.srcObject = null;
  const ids = cam.session.slice();
  cam.session = [];
  if (ids.length) { state.tab = 'pages'; setSelecting(true, ids); }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.view === 'camera' && (!cam.track || cam.track.readyState === 'ended')) {
    const session = cam.session;
    startCamera().then(() => { cam.session = session; });
  }
});

function loop() {
  if (state.view !== 'camera' || !cam.stream || cam.review) return;
  const vw = video.videoWidth, vh = video.videoHeight;
  if (vw && vh) {
    const s = 320 / Math.max(vw, vh);
    const sw = Math.round(vw * s), sh = Math.round(vh * s);
    if (small.width !== sw || small.height !== sh) { small.width = sw; small.height = sh; }
    sctx.drawImage(video, 0, 0, sw, sh);
    const r = detectDocument(sctx.getImageData(0, 0, sw, sh).data, sw, sh);
    updateLiveQuad(r && r.quad);
    drawOverlay();
    maybeAutoCapture();
  }
  cam.timer = setTimeout(() => requestAnimationFrame(loop), 70);
}
const maxDist = (a, b) => Math.max(...a.map((p, i) => Math.hypot(p.x - b[i].x, p.y - b[i].y)));
function updateLiveQuad(q) {
  const now = performance.now();
  if (!q) {
    if (now - cam.lastSeen > 500) { cam.quad = null; cam.stableSince = 0; cam.autoLock = false; }
    return;
  }
  cam.lastSeen = now;
  if (cam.quad && maxDist(q, cam.quad) < 0.08) {
    const moved = maxDist(q, cam.quad);
    cam.quad = cam.quad.map((p, i) => ({ x: p.x * 0.55 + q[i].x * 0.45, y: p.y * 0.55 + q[i].y * 0.45 }));
    if (moved < 0.02) { if (!cam.stableSince) cam.stableSince = now; } else cam.stableSince = 0;
  } else {
    cam.quad = q;
    cam.stableSince = 0;
    cam.autoLock = false;
  }
}
function mediaRect(vw, vh) {
  const cw = overlay.clientWidth, ch = overlay.clientHeight;
  const s = Math.min(cw / vw, ch / vh);
  return { x: (cw - vw * s) / 2, y: (ch - vh * s) / 2, w: vw * s, h: vh * s };
}
const videoRect = () => mediaRect(video.videoWidth, video.videoHeight);
function drawOverlay() {
  const dpr = window.devicePixelRatio || 1;
  const cw = overlay.clientWidth, ch = overlay.clientHeight;
  if (overlay.width !== Math.round(cw * dpr) || overlay.height !== Math.round(ch * dpr)) {
    overlay.width = Math.round(cw * dpr);
    overlay.height = Math.round(ch * dpr);
  }
  const ctx = overlay.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  const hint = $('#camHint span');
  if (cam.review) { drawReview(ctx, hint); return; }
  if (!cam.quad) { hint.textContent = 'Point at a document'; return; }
  const r = videoRect();
  const pts = cam.quad.map((p) => [r.x + p.x * r.w, r.y + p.y * r.h]);
  const stable = cam.stableSince && performance.now() - cam.stableSince > 400;
  const color = stable ? '61,220,132' : '79,140,255';
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.fillStyle = `rgba(${color},0.22)`;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = `rgb(${color})`;
  ctx.stroke();
  for (const [x, y] of pts) { ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.fillStyle = `rgb(${color})`; ctx.fill(); }
  hint.textContent = settings.autoCapture ? (cam.autoLock ? 'Captured – move to the next page' : 'Hold steady…') : 'Document detected – tap to capture';
}
function maybeAutoCapture() {
  if (!settings.autoCapture || !cam.quad || cam.autoLock || cam.busy || !cam.stableSince) return;
  const now = performance.now();
  if (now - cam.stableSince > 1200 && now - cam.lastShot > 2000) { cam.autoLock = true; capture(); }
}
async function capture() {
  if (cam.busy || !cam.stream || cam.review) return;
  if (!video.videoWidth) return;
  cam.busy = true;
  cam.lastShot = performance.now();
  perfStart('Shutter');
  const f = $('#flash');
  f.style.transition = 'none';
  f.style.opacity = '0.7';
  requestAnimationFrame(() => { f.style.transition = ''; f.style.opacity = '0'; });
  navigator.vibrate?.(30);
  // Auto-capture and Original style save straight away; otherwise the user checks the corners first.
  const review = settings.reviewCorners !== false && settings.mode !== 'original' && !cam.autoLock;
  try {
    const shot = await grabFrame();
    const live = shot.fromVideo && cam.quad ? cam.quad.map((p) => ({ ...p })) : null;
    if (review) { enterReview(shot.blob, live); return; }
    const blob = await shot.blob;
    freeze.width = freeze.height = 0;
    await keepPhoto(blob, { hint: live });
  } catch (e) {
    toast('Capture failed: ' + (e.message || e));
  } finally { cam.busy = false; }
}
// Draw the current frame into #camFreeze; the JPEG is encoded in the background.
async function grabFrame() {
  if (cam.imageCapture) {
    try {
      const b = await cam.imageCapture.takePhoto();
      const bm = await createImageBitmap(b);
      freeze.width = bm.width; freeze.height = bm.height;
      freeze.getContext('2d').drawImage(bm, 0, 0);
      bm.close();
      return { blob: Promise.resolve(b), fromVideo: false };
    } catch { /* fall back to the video frame */ }
  }
  freeze.width = video.videoWidth; freeze.height = video.videoHeight;
  freeze.getContext('2d').drawImage(video, 0, 0);
  return { blob: toBlob(freeze, 'image/jpeg', 0.92), fromVideo: true };
}
async function keepPhoto(blob, opts) {
  const page = await addPhoto(blob, opts);
  cam.session.push(page.id);
  const cnt = $('#camCount');
  cnt.textContent = cam.session.length;
  cnt.hidden = false;
}

// ---------- corner check after a shot: frozen frame + draggable corners ----------
const freeze = $('#camFreeze'), camLoupe = $('#camLoupe');
const rv = { blob: null, quad: null, w: 0, h: 0, drag: -1, grab: null, touched: false };
const INSET = [{ x: 0.08, y: 0.08 }, { x: 0.92, y: 0.08 }, { x: 0.92, y: 0.92 }, { x: 0.08, y: 0.92 }];
function enterReview(blob, quad) {
  Object.assign(rv, { blob, quad: quad || INSET.map((p) => ({ ...p })), w: freeze.width, h: freeze.height, drag: -1, touched: false });
  cam.review = true;
  clearTimeout(cam.timer);
  video.pause();
  $('#camera').classList.add('review');
  freeze.hidden = false;
  layoutFreeze();
  drawOverlay();
  perfEnd('Shutter');
  // After the frame is on screen, refine the corners on the full-resolution still
  // (sharper and steadier than the live preview), unless the user already moved them.
  requestAnimationFrame(() => setTimeout(() => {
    if (!cam.review || rv.touched || rv.blob !== blob) return;
    const q = detectOn(freeze, rv.w, rv.h);
    if (q) { rv.quad = q; drawOverlay(); }
  }, 0));
}
function exitReview() {
  if (!cam.review) return;
  cam.review = false;
  rv.blob = null;
  $('#camera').classList.remove('review');
  freeze.hidden = true;
  freeze.width = freeze.height = 0;
  camLoupe.hidden = true;
  if (cam.stream && state.view === 'camera') { video.play().catch(() => {}); loop(); }
}
function keepReview() {
  if (!cam.review) return;
  perfStart('Keep');
  const blob = rv.blob, quad = rv.quad.map((p) => ({ ...p }));
  exitReview();
  perfEnd('Keep');
  blob.then((b) => keepPhoto(b, { quad })).catch((e) => toast('Capture failed: ' + (e.message || e)));
}
function layoutFreeze() {
  const r = mediaRect(rv.w, rv.h);
  Object.assign(freeze.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
}
function drawReview(ctx, hint) {
  hint.textContent = 'Drag the corners to the edges of the page';
  const r = mediaRect(rv.w, rv.h);
  const pts = rv.quad.map((p) => [r.x + p.x * r.w, r.y + p.y * r.h]);
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.w, r.h);
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.fillStyle = 'rgba(0,0,0,0.5)';
  ctx.fill('evenodd');
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#4f8cff';
  ctx.stroke();
  pts.forEach(([x, y], i) => {
    ctx.beginPath();
    ctx.arc(x, y, rv.drag === i ? 15 : 12, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(79,140,255,0.35)';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  });
}
overlay.addEventListener('pointerdown', (e) => {
  if (!cam.review) return;
  const r = mediaRect(rv.w, rv.h), b = overlay.getBoundingClientRect();
  const px = e.clientX - b.left - r.x, py = e.clientY - b.top - r.y;
  let best = -1, bd = 60;
  rv.quad.forEach((p, i) => { const d = Math.hypot(p.x * r.w - px, p.y * r.h - py); if (d < bd) { bd = d; best = i; } });
  if (best < 0) return;
  rv.drag = best;
  rv.touched = true;
  rv.grab = { dx: rv.quad[best].x * r.w - px, dy: rv.quad[best].y * r.h - py };
  overlay.setPointerCapture(e.pointerId);
  moveReviewCorner(e);
  e.preventDefault();
});
overlay.addEventListener('pointermove', (e) => { if (cam.review && rv.drag >= 0) moveReviewCorner(e); });
const endReviewDrag = () => { if (rv.drag < 0) return; rv.drag = -1; camLoupe.hidden = true; drawOverlay(); };
overlay.addEventListener('pointerup', endReviewDrag);
overlay.addEventListener('pointercancel', endReviewDrag);
function moveReviewCorner(e) {
  const r = mediaRect(rv.w, rv.h), b = overlay.getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (e.clientX - b.left - r.x + rv.grab.dx) / r.w));
  const y = Math.min(1, Math.max(0, (e.clientY - b.top - r.y + rv.grab.dy) / r.h));
  rv.quad[rv.drag] = { x, y };
  drawOverlay();
  paintLoupe(camLoupe, freeze, x, y, r.w, rv.w, rv.h, overlay.clientWidth);
}
window.addEventListener('resize', () => { if (cam.review) { layoutFreeze(); drawOverlay(); } });

function updateCamThumb(page) {
  if (!cam.session.includes(page.id) || !page.thumb) return;
  const img = $('#camThumbImg');
  img.src = thumbUrl(page);
  img.hidden = false;
}
function updateCamButtons() {
  $('#camMode').textContent = MODE_LABEL[settings.mode];
  $('#camAuto').textContent = settings.autoCapture ? 'Auto: on' : 'Auto: off';
  $('#camAuto').classList.toggle('on', settings.autoCapture);
  $('#camTorch').classList.toggle('on', cam.torch);
}

// ---------- page editor (crop corners, style, rotation) ----------
const ed = { page: null, quad: null, mode: 'scan', rotation: 0, url: null, orig: null, out: null, cache: null, drag: -1, previewOn: false, previewUrl: null };
const edImg = $('#edImg'), edSvg = $('#edSvg'), stage = $('#stage'), loupe = $('#loupe');

async function openEditor(id, replace) {
  const page = state.pages.find((p) => p.id === id);
  if (!page) return;
  if (page.error) {
    page.error = undefined;
    page.pending = true;
    updateTile(page);
    enqueue(() => processPage(page))
      .catch((e) => { page.error = e.message; toast('Processing failed: ' + e.message); })
      .finally(() => updateTile(page));
    return;
  }
  if (page.pending) { toast('Still processing…'); return; }
  Object.assign(ed, {
    page, orig: null, out: null, cache: null, previewOn: false,
    quad: (page.quad || FULL).map((p) => ({ ...p })),
    mode: page.mode, rotation: page.rotation || 0,
  });
  // Show the editor immediately; the small preview image fills in a moment later.
  edImg.removeAttribute('src');
  edSvg.innerHTML = '';
  openView('editor', replace);
  updateEditorUI();
  const pending = prevCache.get(id) || getPreview(page);
  prevCache.delete(id);
  let prev = await pending;
  if (!prev) prev = await getPreview(page);
  if (ed.page !== page) return;
  ed.url = URL.createObjectURL(prev);
  edImg.src = ed.url;
  await edImg.decode().catch(() => {});
  if (ed.page !== page) return;
  layoutEditor();
  perfEnd('Editor');
  db.get('blobs', id + '/out').then((b) => { if (ed.page === page) ed.out = b; });
}
function closeEditor() {
  if (ed.url) URL.revokeObjectURL(ed.url);
  if (ed.previewUrl) URL.revokeObjectURL(ed.previewUrl);
  Object.assign(ed, { page: null, url: null, previewUrl: null, orig: null, out: null, cache: null });
  edImg.removeAttribute('src');
  $('#edPrev').removeAttribute('src');
}
function imgRect() {
  const sw = stage.clientWidth, sh = stage.clientHeight;
  const iw = edImg.naturalWidth || 1, ih = edImg.naturalHeight || 1;
  const s = Math.min((sw - 24) / iw, (sh - 24) / ih);
  const w = iw * s, h = ih * s;
  return { x: (sw - w) / 2, y: (sh - h) / 2, w, h };
}
function layoutEditor() {
  if (state.view !== 'editor') return;
  const r = imgRect();
  for (const el of [edImg, edSvg]) Object.assign(el.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
  edSvg.setAttribute('viewBox', `0 0 ${r.w} ${r.h}`);
  drawEditor();
}
function drawEditor() {
  const r = imgRect();
  if (ed.mode === 'original') { edSvg.innerHTML = ''; return; }
  const pts = ed.quad.map((p) => [p.x * r.w, p.y * r.h]);
  const poly = pts.map((p) => p.join(',')).join(' ');
  edSvg.innerHTML =
    `<path d="M0,0H${r.w}V${r.h}H0Z M${pts.map((p) => p.join(',')).join(' L')}Z" fill="rgba(0,0,0,.5)" fill-rule="evenodd"/>` +
    `<polygon points="${poly}" fill="rgba(79,140,255,.12)" stroke="#4f8cff" stroke-width="2.5" stroke-linejoin="round"/>` +
    pts.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="${ed.drag === i ? 14 : 11}" fill="rgba(79,140,255,.35)" stroke="#fff" stroke-width="2.5"/>`).join('');
}
function updateEditorUI() {
  document.querySelectorAll('#edModes button').forEach((b) => b.classList.toggle('on', b.dataset.mode === ed.mode));
  const crop = ed.mode !== 'original';
  $('#edAuto').disabled = $('#edFull').disabled = !crop;
  $('#edRotate').textContent = ed.rotation ? `Rotate ↻ ${ed.rotation}°` : 'Rotate ↻';
  $('#edPreview').classList.toggle('on', ed.previewOn);
  $('#edPreview').textContent = ed.previewOn ? 'Edit corners' : 'Preview';
  $('#edPrev').hidden = !ed.previewOn;
  drawEditor();
}
function editKey() { return JSON.stringify([ed.mode, ed.rotation, ed.mode === 'original' ? null : ed.quad]); }
async function editorRender() {
  const key = editKey();
  if (ed.cache?.key === key) return ed.cache.result;
  const p = ed.page;
  if (ed.out && !p.rendering && key === JSON.stringify([p.mode, p.rotation || 0, p.mode === 'original' ? null : p.quad || FULL])) return { out: ed.out };
  $('#edBusy').hidden = false;
  try {
    ed.orig ||= await db.get('blobs', ed.page.id + '/orig');
    const { img, done } = await loadImage(ed.orig);
    try {
      const result = await renderOutput({ ...ed.page, quad: ed.quad, mode: ed.mode, rotation: ed.rotation }, img);
      ed.cache = { key, result };
      return result;
    } finally { done(); }
  } finally { $('#edBusy').hidden = true; }
}
async function showPreview() {
  const page = ed.page;
  const r = await editorRender();
  if (ed.page !== page || !ed.previewOn) return;
  if (ed.previewUrl) URL.revokeObjectURL(ed.previewUrl);
  ed.previewUrl = URL.createObjectURL(r.out);
  $('#edPrev').src = ed.previewUrl;
}
function invalidatePreview() { if (ed.previewOn) showPreview().catch((e) => toast(e.message)); }

stage.addEventListener('pointerdown', (e) => {
  if (ed.previewOn || ed.mode === 'original' || !ed.page) return;
  const r = imgRect(), sr = stage.getBoundingClientRect();
  const px = e.clientX - sr.left - r.x, py = e.clientY - sr.top - r.y;
  let best = -1, bd = 56;
  ed.quad.forEach((p, i) => { const d = Math.hypot(p.x * r.w - px, p.y * r.h - py); if (d < bd) { bd = d; best = i; } });
  if (best < 0) return;
  ed.drag = best;
  ed.grab = { dx: ed.quad[best].x * r.w - px, dy: ed.quad[best].y * r.h - py };
  stage.setPointerCapture(e.pointerId);
  moveCorner(e);
  e.preventDefault();
});
stage.addEventListener('pointermove', (e) => { if (ed.drag >= 0) moveCorner(e); });
const endDrag = () => { if (ed.drag < 0) return; ed.drag = -1; loupe.hidden = true; drawEditor(); };
stage.addEventListener('pointerup', endDrag);
stage.addEventListener('pointercancel', endDrag);
function moveCorner(e) {
  const r = imgRect(), sr = stage.getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (e.clientX - sr.left - r.x + ed.grab.dx) / r.w));
  const y = Math.min(1, Math.max(0, (e.clientY - sr.top - r.y + ed.grab.dy) / r.h));
  ed.quad[ed.drag] = { x, y };
  drawEditor();
  drawLoupe(x, y, r);
}
function drawLoupe(nx, ny, r) {
  paintLoupe(loupe, edImg, nx, ny, r.w, edImg.naturalWidth, edImg.naturalHeight, stage.clientWidth);
}
// Magnified circle around a corner while it is dragged (on the side away from the finger).
function paintLoupe(cv, src, nx, ny, dispW, iw, ih, boxW) {
  const dpr = window.devicePixelRatio || 1, size = 120;
  if (cv.width !== size * dpr) { cv.width = cv.height = size * dpr; }
  cv.hidden = false;
  cv.style.left = nx < 0.5 ? `${boxW - size - 8}px` : '8px';
  const ctx = cv.getContext('2d');
  const zoom = 3 * (dispW / iw); // css px per image px
  const span = size / zoom;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(src, nx * iw - span / 2, ny * ih - span / 2, span, span, 0, 0, size, size);
  ctx.strokeStyle = '#4f8cff';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(size / 2, 0); ctx.lineTo(size / 2, size);
  ctx.moveTo(0, size / 2); ctx.lineTo(size, size / 2);
  ctx.stroke();
}
window.addEventListener('resize', () => { if (state.view === 'editor') layoutEditor(); });

// ---------- PDF creation & export ----------
let pdfOrder = [];
function openPdfDialog() {
  pdfOrder = state.selected.filter((id) => state.pages.some((p) => p.id === id));
  if (!pdfOrder.length) return;
  $('#pdfName').value = defaultName();
  $('#pdfSize').value = settings.pageSize;
  renderPdfOrder();
  $('#pdfDlg').showModal();
}
function renderPdfOrder() {
  $('#pdfOrder').replaceChildren(...pdfOrder.map((id, i) => {
    const p = state.pages.find((x) => x.id === id);
    const li = document.createElement('li');
    li.innerHTML = `<img alt=""><span>Page ${i + 1}${p.pending ? ' (processing…)' : ''}</span><button data-a="up" ${i ? '' : 'disabled'}>↑</button><button data-a="down" ${i < pdfOrder.length - 1 ? '' : 'disabled'}>↓</button><button data-a="rm">✕</button>`;
    if (p.thumb) li.querySelector('img').src = thumbUrl(p);
    li.dataset.i = i;
    return li;
  }));
  $('#pdfGo').disabled = !pdfOrder.length;
}
$('#pdfOrder').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const i = +b.closest('li').dataset.i;
  if (b.dataset.a === 'up') [pdfOrder[i - 1], pdfOrder[i]] = [pdfOrder[i], pdfOrder[i - 1]];
  else if (b.dataset.a === 'down') [pdfOrder[i + 1], pdfOrder[i]] = [pdfOrder[i], pdfOrder[i + 1]];
  else pdfOrder.splice(i, 1);
  renderPdfOrder();
});
async function createPdf() {
  const name = $('#pdfName').value.trim() || defaultName();
  const pageSize = $('#pdfSize').value;
  $('#pdfDlg').close();
  busy('Creating PDF…');
  try {
    await chain; // wait for any pages still processing
    const [{ buildPdf }] = await Promise.all([import('./pdf.js')]);
    const images = [];
    for (const id of pdfOrder) {
      const p = state.pages.find((x) => x.id === id);
      const blob = p && (await db.get('blobs', id + '/out'));
      if (blob) images.push({ blob, w: p.outW, h: p.outH });
    }
    if (!images.length) throw new Error('No processed pages to include.');
    const pdf = await buildPdf(images, { pageSize, title: name });
    const doc = { id: uid(), name, created: Date.now(), pages: images.length, size: pdf.size, pageIds: pdfOrder.slice() };
    await db.put('blobs', pdf, doc.id + '/pdf');
    await db.put('docs', doc);
    state.docs.unshift(doc);
    state.tab = 'pdfs';
    setSelecting(false);
    busy();
    openDoc(doc, pdf);
  } catch (e) {
    busy();
    toast('Could not create PDF: ' + (e.message || e), 4000);
  }
}

function canShareFile(file) { try { return !!navigator.canShare?.({ files: [file] }); } catch { return false; } }
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
async function shareFile(blob, name, type) {
  const file = new File([blob], name, { type });
  try { await navigator.share({ files: [file] }); return true; } catch (e) {
    if (e.name === 'AbortError') return false;
    throw e;
  }
}
async function saveDoc(doc, blob) {
  const name = fileName(doc.name);
  if (window.showSaveFilePicker) {
    try {
      const h = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'PDF document', accept: { 'application/pdf': ['.pdf'] } }] });
      const w = await h.createWritable();
      await w.write(blob);
      await w.close();
      toast('Saved ' + name);
      return;
    } catch (e) { if (e.name === 'AbortError') return; }
  }
  // Phones: the share sheet covers Save to Files (pick any folder), Google Drive, Mail, AirDrop…
  if (canShareFile(new File([blob], name, { type: 'application/pdf' }))) {
    await shareFile(blob, name, 'application/pdf');
    return;
  }
  downloadBlob(blob, name);
  toast('Downloading ' + name);
}

// ---------- PDF ⋯ menu: save/share, rename, delete ----------
const menu = { doc: null, blob: null };
async function openDocMenu(doc, anchor, blob) {
  // Load the file first so "Save or share…" can open the share sheet directly from the tap.
  menu.doc = doc;
  menu.blob = blob || (await db.get('blobs', doc.id + '/pdf'));
  const m = $('#docMenu');
  const r = anchor.getBoundingClientRect();
  m.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
  m.style.left = 'auto';
  m.showPopover();
  const h = m.offsetHeight;
  const below = r.bottom + 6 + h < window.innerHeight - 8;
  m.style.top = (below ? r.bottom + 6 : Math.max(8, r.top - 6 - h)) + 'px';
}
async function docAction(a) {
  const { doc, blob } = menu;
  $('#docMenu').hidePopover();
  if (!doc) return;
  if (a === 'share') {
    if (!blob) { toast('PDF data is missing.'); return; }
    await saveDoc(doc, blob).catch((e) => toast(e.message));
  } else if (a === 'rename') {
    const n = prompt('PDF name', doc.name);
    if (!n || !n.trim()) return;
    doc.name = n.trim();
    await db.put('docs', doc);
    if (state.view === 'viewer' && vw.doc === doc) $('#vwCount').textContent = doc.name;
    renderHome();
  } else if (a === 'delete') {
    if (!confirm(`Delete “${doc.name}” from DocScan and this device? This cannot be undone. (The photos stay in the app.)`)) return;
    state.docs = state.docs.filter((d) => d.id !== doc.id);
    await db.del('docs', doc.id);
    await db.del('blobs', doc.id + '/pdf');
    if (state.view === 'viewer' && vw.doc === doc) closeView();
    renderHome();
    toast(`Deleted “${doc.name}”`);
  }
}

// ---------- photo viewer: pinch / double-tap / wheel zoom, pan, swipe between photos ----------
const vw = { kind: 'photos', doc: null, docBlob: null, pdfItems: null, idx: 0, url: null, blob: null, w: 1, h: 1, s: 1, tx: 0, ty: 0, fit: 1, ptrs: new Map(), g: null, lastTap: null, tapTimer: 0, token: 0 };
const vwStage = $('#vwStage'), vwImg = $('#vwImg');
const viewablePages = () => state.pages.filter((p) => !p.pending && !p.error && p.outW);

function viewerItems() {
  if (vw.kind === 'pdf') return vw.pdfItems || [];
  return viewablePages().map((p) => ({ id: p.id, w: p.outW, h: p.outH, thumb: thumbUrl(p), sub: MODE_LABEL[p.mode], load: () => db.get('blobs', p.id + '/out') }));
}
function setViewerKind(kind) {
  vw.kind = kind;
  $('#vwEdit').hidden = kind !== 'photos';
  $('#vwMore').hidden = kind !== 'pdf';
  $('#viewer').classList.remove('bare');
  $('.vw-hint').textContent = kind === 'pdf' ? 'Pinch or double-tap to zoom · swipe for next page' : 'Pinch or double-tap to zoom · swipe for next';
}
async function openViewer(id, replace) {
  const i = viewablePages().findIndex((p) => p.id === id);
  if (i < 0) return;
  setViewerKind('photos');
  vw.doc = vw.docBlob = vw.pdfItems = null;
  openView('viewer', replace);
  await showViewerPage(i);
  prefetchEditor(id);
}
// Open a PDF for reading right away: its pages are the JPEGs embedded in the file.
async function openDoc(doc, blob) {
  blob = blob || (await db.get('blobs', doc.id + '/pdf'));
  if (!blob) { toast('PDF data is missing.'); return; }
  const { extractPdfImages } = await import('./pdf.js');
  const pages = await extractPdfImages(blob);
  if (!pages.length) { toast('Could not read this PDF.'); return; }
  setViewerKind('pdf');
  vw.doc = doc;
  vw.docBlob = blob;
  vw.pdfItems = pages.map((pg, i) => ({ id: doc.id + ':' + i, w: pg.w, h: pg.h, thumb: '', sub: '', load: async () => pg.blob }));
  if (state.view !== 'viewer') openView('viewer');
  await showViewerPage(0);
}
function closeViewer() {
  vw.token++;
  if (vw.url) URL.revokeObjectURL(vw.url);
  vw.url = vw.blob = null;
  vw.pdfItems = vw.docBlob = vw.doc = null;
  vwImg.removeAttribute('src');
}
async function showViewerPage(i, refresh) {
  const list = viewerItems();
  if (!list.length) { closeView(); return; }
  i = Math.max(0, Math.min(list.length - 1, i));
  const p = list[i];
  const token = ++vw.token;
  vw.idx = i;
  if (vw.kind === 'pdf') {
    $('#vwCount').textContent = vw.doc.name;
    $('#vwStyle').textContent = `Page ${i + 1} of ${list.length}`;
  } else {
    $('#vwCount').textContent = `${i + 1} / ${list.length}`;
    $('#vwStyle').textContent = p.sub;
  }
  vw.w = p.w; vw.h = p.h;
  vwImg.style.width = vw.w + 'px';
  vwImg.style.height = vw.h + 'px';
  if (!refresh || !vw.url) { if (p.thumb) vwImg.src = p.thumb; else vwImg.removeAttribute('src'); } // instant low-res first
  fitViewer();
  const blob = await p.load();
  if (token !== vw.token || !blob) return;
  const url = URL.createObjectURL(blob);
  const im = new Image();
  im.src = url;
  await im.decode().catch(() => {});
  if (token !== vw.token) { URL.revokeObjectURL(url); return; }
  if (vw.url) URL.revokeObjectURL(vw.url);
  vw.url = url; vw.blob = blob;
  vwImg.src = url;
  perfEnd('Viewer'); perfEnd('PDF');
}
function applyViewer(anim) {
  vwImg.classList.toggle('anim', !!anim);
  vwImg.style.transform = `translate(${vw.tx}px,${vw.ty}px) scale(${vw.s})`;
}
function fitViewer(anim) {
  const sw = vwStage.clientWidth, sh = vwStage.clientHeight;
  vw.fit = Math.min(sw / vw.w, sh / vw.h);
  vw.s = vw.fit;
  vw.tx = (sw - vw.w * vw.s) / 2;
  vw.ty = (sh - vw.h * vw.s) / 2;
  applyViewer(anim);
}
const maxScale = () => Math.max(vw.fit * 6, 2);
function zoomAt(s, cx, cy, anim) {
  s = Math.max(vw.fit, Math.min(maxScale(), s));
  const ix = (cx - vw.tx) / vw.s, iy = (cy - vw.ty) / vw.s;
  vw.s = s; vw.tx = cx - ix * s; vw.ty = cy - iy * s;
  clampViewer();
  applyViewer(anim);
}
function clampViewer() {
  const sw = vwStage.clientWidth, sh = vwStage.clientHeight, W = vw.w * vw.s, H = vw.h * vw.s;
  vw.tx = W <= sw ? (sw - W) / 2 : Math.min(0, Math.max(sw - W, vw.tx));
  vw.ty = H <= sh ? (sh - H) / 2 : Math.min(0, Math.max(sh - H, vw.ty));
}
function bindViewerGestures() {
  const local = (e) => { const r = vwStage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const snapshot = () => {
    const pts = [...vw.ptrs.values()];
    const c = { x: pts.reduce((a, p) => a + p.x, 0) / pts.length, y: pts.reduce((a, p) => a + p.y, 0) / pts.length };
    const d = pts.length > 1 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
    return { c, d, n: pts.length };
  };
  const begin = (moved) => {
    const { c, d, n } = snapshot();
    vw.g = { c0: c, d0: d, n, s0: vw.s, tx0: vw.tx, ty0: vw.ty, moved: !!moved, t: performance.now() };
  };
  vwStage.addEventListener('pointerdown', (e) => {
    vwStage.setPointerCapture(e.pointerId);
    vw.ptrs.set(e.pointerId, local(e));
    begin(vw.g && vw.ptrs.size > 1);
  });
  vwStage.addEventListener('pointermove', (e) => {
    if (!vw.ptrs.has(e.pointerId) || !vw.g) return;
    vw.ptrs.set(e.pointerId, local(e));
    const g = vw.g, { c, d, n } = snapshot();
    if (Math.hypot(c.x - g.c0.x, c.y - g.c0.y) > 8 || n > 1) g.moved = true;
    if (n > 1 && g.d0) {
      const s = Math.max(vw.fit * 0.7, Math.min(maxScale(), (g.s0 * d) / g.d0));
      const ix = (g.c0.x - g.tx0) / g.s0, iy = (g.c0.y - g.ty0) / g.s0;
      vw.s = s; vw.tx = c.x - ix * s; vw.ty = c.y - iy * s;
    } else if (vw.s > vw.fit * 1.01) {
      vw.tx = g.tx0 + (c.x - g.c0.x);
      vw.ty = g.ty0 + (c.y - g.c0.y);
    } else {
      vw.tx = g.tx0 + (c.x - g.c0.x); // swipe preview
    }
    applyViewer();
  });
  const end = (e) => {
    if (!vw.ptrs.has(e.pointerId)) return;
    const p = local(e);
    vw.ptrs.delete(e.pointerId);
    const g = vw.g;
    if (vw.ptrs.size) { begin(true); return; } // pinch → pan with remaining finger
    vw.g = null;
    if (!g) return;
    if (!g.moved && g.n === 1 && performance.now() - g.t < 350) { onTap(p); return; }
    if (vw.s <= vw.fit * 1.01 && g.n === 1) {
      const dx = p.x - g.c0.x;
      const list = viewerItems();
      if (dx < -60 && vw.idx < list.length - 1) { showViewerPage(vw.idx + 1); return; }
      if (dx > 60 && vw.idx > 0) { showViewerPage(vw.idx - 1); return; }
      fitViewer(true);
      return;
    }
    if (vw.s < vw.fit) { fitViewer(true); return; }
    clampViewer();
    applyViewer(true);
  };
  vwStage.addEventListener('pointerup', end);
  vwStage.addEventListener('pointercancel', end);
  vwStage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = local(e);
    zoomAt(vw.s * Math.exp(-e.deltaY * 0.002), p.x, p.y);
  }, { passive: false });
  window.addEventListener('keydown', (e) => {
    if (state.view !== 'viewer') return;
    if (e.key === 'ArrowRight') showViewerPage(vw.idx + 1);
    else if (e.key === 'ArrowLeft') showViewerPage(vw.idx - 1);
    else if (e.key === 'Escape') closeView();
  });
  window.addEventListener('resize', () => { if (state.view === 'viewer') fitViewer(); });
  function onTap(p) {
    const now = performance.now();
    if (vw.lastTap && now - vw.lastTap.t < 300 && Math.hypot(p.x - vw.lastTap.x, p.y - vw.lastTap.y) < 30) {
      clearTimeout(vw.tapTimer);
      vw.lastTap = null;
      if (vw.s > vw.fit * 1.05) fitViewer(true);
      else zoomAt(Math.max(vw.fit * 2.5, Math.min(1, maxScale())), p.x, p.y, true);
      return;
    }
    vw.lastTap = { t: now, x: p.x, y: p.y };
    clearTimeout(vw.tapTimer);
    vw.tapTimer = setTimeout(() => $('#viewer').classList.toggle('bare'), 300);
  }
}
async function shareViewerImage() {
  const p = viewablePages().find((x) => x.id === viewerItems()[vw.idx]?.id);
  if (!p || !vw.blob) { toast('Image is still loading…'); return; }
  const name = photoFileName(p);
  if (canShareFile(new File([vw.blob], name, { type: 'image/jpeg' }))) await shareFile(vw.blob, name, 'image/jpeg');
  else downloadBlob(vw.blob, name);
}

// ---------- where photos are saved ----------
// Every photo (original + chosen style) always lives in the app's on-device storage (IndexedDB).
// Where the browser allows it (Chrome/Edge: File System Access API), each photo is also written
// as a JPEG into a folder the user picks. iOS Safari has no such API, so there we offer bulk export.
const fsSupported = typeof window.showDirectoryPicker === 'function';
const folder = { handle: null, ok: false };
function photoFileName(p, suffix = '') {
  const d = new Date(p.created), z = (v) => String(v).padStart(2, '0');
  return `DocScan ${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}.${z(d.getMinutes())}.${z(d.getSeconds())} ${p.id.slice(-4)}${suffix}.jpg`;
}
async function loadFolder() {
  if (!fsSupported) return;
  try { folder.handle = (await db.get('blobs', 'settings/folder')) || null; } catch { folder.handle = null; }
  if (folder.handle) {
    try { folder.ok = (await folder.handle.queryPermission({ mode: 'readwrite' })) === 'granted'; } catch { folder.ok = false; }
  }
  renderFolderBanner();
}
async function chooseFolder() {
  const h = await window.showDirectoryPicker({ id: 'docscan-photos', mode: 'readwrite', startIn: 'pictures' });
  folder.handle = h;
  folder.ok = true;
  await db.put('blobs', h, 'settings/folder');
  renderFolderBanner();
  renderWhere();
  await copyAllToFolder();
}
async function reconnectFolder() {
  if (!folder.handle) return;
  folder.ok = (await folder.handle.requestPermission({ mode: 'readwrite' })) === 'granted';
  renderFolderBanner();
  if (folder.ok) await copyAllToFolder();
}
async function forgetFolder() {
  folder.handle = null;
  folder.ok = false;
  await db.del('blobs', 'settings/folder');
  renderFolderBanner();
  renderWhere();
  toast('Photos stay in the app; new ones are no longer copied to a folder.');
}
async function writeFile(name, blob) {
  const fh = await folder.handle.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(blob);
  await w.close();
}
async function copyToFolder(p, out, orig) {
  if (!folder.handle || !folder.ok) return false;
  try {
    await writeFile(photoFileName(p), out);
    if (settings.folderOriginals) {
      orig = orig || (await db.get('blobs', p.id + '/orig'));
      if (orig) await writeFile(photoFileName(p, ' original'), orig);
    }
    return true;
  } catch (e) {
    folder.ok = false;
    renderFolderBanner();
    toast('Could not write to the folder: ' + e.message);
    return false;
  }
}
async function removeFromFolder(pages) {
  if (!folder.handle || !folder.ok) return;
  for (const p of pages) {
    for (const name of [photoFileName(p), photoFileName(p, ' original')]) {
      try { await folder.handle.removeEntry(name); } catch { /* not there */ }
    }
  }
}
async function copyAllToFolder() {
  let n = 0;
  for (const p of state.pages) {
    if (p.pending || p.error) continue;
    const out = await db.get('blobs', p.id + '/out');
    if (out && (await copyToFolder(p, out))) n++;
    else if (!folder.ok) break;
  }
  if (n) toast(`Saved ${n} photo${n === 1 ? '' : 's'} to “${folder.handle.name}”`);
}
function renderFolderBanner() {
  const b = $('#folderBanner');
  b.hidden = !(folder.handle && !folder.ok);
  if (!b.hidden) b.textContent = `⚠︎ Tap to reconnect your photo folder “${folder.handle.name}” so new photos are copied there.`;
}
function renderWhere() {
  const where = $('#setWhere');
  let t = 'Every photo is saved automatically on this device inside DocScan (the original plus the style you chose), so it is there next time you open the app — even offline.';
  if (fsSupported) {
    t += folder.handle
      ? ` A copy of each photo is also saved as a JPEG in the folder “${folder.handle.name}”${folder.ok ? '' : ' (needs reconnecting)'}. Browsers show only the folder name, not its full path.`
      : ' You can also choose a folder on this device; every photo will then be saved there as a JPEG too.';
  } else {
    t += ' This browser does not let web apps save into a folder of your choice automatically, so the file path cannot be shown or changed here. To keep copies elsewhere, use “Export all photos…” and choose Save Images (Photos) or Save to Files (any folder).';
  }
  where.textContent = t;
  $('#folderCtl').hidden = !fsSupported;
  $('#setFolder span').textContent = folder.handle ? 'Change folder…' : 'Choose folder…';
  $('#setFolderOff').hidden = !folder.handle;
  $('#setOrig').closest('label').hidden = !folder.handle;
}
let exportReady = null;
async function exportAll() {
  const btn = $('#setExportAll span');
  const pages = state.pages.filter((p) => !p.pending && !p.error).slice().reverse();
  if (!pages.length) { toast('No photos to export yet.'); return; }
  if (fsSupported && !exportReady) {
    // Desktop: write everything into a folder the user picks right now.
    const h = await window.showDirectoryPicker({ id: 'docscan-export', mode: 'readwrite', startIn: 'pictures' });
    let n = 0;
    for (const p of pages) {
      const out = await db.get('blobs', p.id + '/out');
      if (!out) continue;
      const fh = await h.getFileHandle(photoFileName(p), { create: true });
      const w = await fh.createWritable(); await w.write(out); await w.close(); n++;
    }
    toast(`Exported ${n} photos to “${h.name}”`);
    return;
  }
  if (!exportReady) {
    // Share sheets must open straight from a tap, so load the files first, then ask for a second tap.
    btn.textContent = 'Preparing…';
    const files = [];
    for (const p of pages) {
      const out = await db.get('blobs', p.id + '/out');
      if (out) files.push(new File([out], photoFileName(p), { type: 'image/jpeg' }));
    }
    exportReady = files;
    if (navigator.canShare?.({ files })) { btn.textContent = `Tap to share ${files.length} photos`; return; }
  }
  const files = exportReady;
  exportReady = null;
  btn.textContent = 'Export all photos…';
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); } catch (e) { if (e.name !== 'AbortError') throw e; }
  } else {
    for (const f of files) downloadBlob(f, f.name);
  }
}

// ---------- settings ----------
async function openSettings() {
  $('#setTheme').value = settings.theme;
  $('#setMode').value = settings.mode;
  $('#setAuto').checked = settings.autoCapture;
  $('#setReview').checked = settings.reviewCorners !== false;
  $('#setSize').value = settings.pageSize;
  $('#setQ').value = settings.quality;
  $('#setQv').textContent = Math.round(settings.quality * 100) + '%';
  $('#setStorage').textContent = '…';
  $('#setOrig').checked = !!settings.folderOriginals;
  exportReady = null;
  $('#setExportAll span').textContent = 'Export all photos…';
  renderWhere();
  $('#setDlg').showModal();
  try {
    const est = await navigator.storage?.estimate?.();
    const persisted = await navigator.storage?.persisted?.();
    $('#setStorage').textContent = (est ? `Using ${fmtSize(est.usage || 0)} of about ${fmtSize(est.quota || 0)} available. ` : '') +
      (persisted ? 'Storage is persistent (won’t be cleared automatically).' : isIOS ? 'Tip: Add to Home Screen so iOS keeps your scans permanently.' : 'Storage may be cleared by the browser if the device runs low on space.');
  } catch { $('#setStorage').textContent = ''; }
}
function readSettings() {
  settings.theme = $('#setTheme').value;
  settings.mode = $('#setMode').value;
  settings.autoCapture = $('#setAuto').checked;
  settings.reviewCorners = $('#setReview').checked;
  settings.pageSize = $('#setSize').value;
  settings.quality = +$('#setQ').value;
  settings.folderOriginals = $('#setOrig').checked;
  saveSettings();
  applyTheme();
}

// ---------- wire up ----------
function bind() {
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => { state.tab = t.dataset.tab; renderHome(); }));
  $('#btnScan').addEventListener('click', (e) => { perfStart('Camera', e.timeStamp); openView('camera'); });
  $('#btnImport').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    state.tab = 'pages';
    const ids = [];
    for (const f of files) ids.push((await addPhoto(f)).id);
    if (ids.length) setSelecting(true, ids);
  });
  $('#btnSelect').addEventListener('click', () => { state.tab = 'pages'; setSelecting(true); });
  $('#btnCancelSel').addEventListener('click', () => setSelecting(false));
  $('#btnSelectAll').addEventListener('click', () => {
    state.selected = state.selected.length === state.pages.length ? [] : state.pages.map((p) => p.id).reverse();
    renderHome();
  });
  $('#btnMakePdf').addEventListener('click', openPdfDialog);
  $('#btnDelSel').addEventListener('click', async () => {
    const n = state.selected.length;
    if (!n || !confirm(`Delete ${n} photo${n === 1 ? '' : 's'} from this device? This cannot be undone.`)) return;
    await removePages(state.selected.slice());
    setSelecting(false);
  });
  // Tap a photo to view the finished image; press and hold to edit it.
  const press = { timer: 0, pre: 0, tile: null, x: 0, y: 0, fired: false };
  const endPress = () => {
    clearTimeout(press.timer); clearTimeout(press.pre);
    press.tile?.classList.remove('press');
    press.tile = null;
  };
  $('#grid').addEventListener('pointerdown', (e) => {
    const t = e.target.closest('.tile');
    press.fired = false;
    if (!t || state.selecting || (e.pointerType === 'mouse' && e.button !== 0)) return;
    endPress();
    Object.assign(press, { tile: t, x: e.clientX, y: e.clientY });
    t.classList.add('press');
    press.pre = setTimeout(() => prefetchEditor(t.dataset.id), 200);
    press.timer = setTimeout(() => {
      const id = t.dataset.id;
      endPress();
      press.fired = true;
      perfStart('Editor', performance.now());
      openEditor(id).catch((err) => toast(err.message));
    }, 450);
  });
  $('#grid').addEventListener('pointermove', (e) => {
    if (press.tile && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) endPress();
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) $('#grid').addEventListener(ev, endPress);
  $('#grid').addEventListener('contextmenu', (e) => { if (e.target.closest('.tile')) e.preventDefault(); });
  $('#grid').addEventListener('click', (e) => {
    const t = e.target.closest('.tile');
    if (!t) return;
    if (press.fired) { press.fired = false; return; } // the long press already opened the editor
    const id = t.dataset.id;
    if (state.selecting) {
      const i = state.selected.indexOf(id);
      if (i >= 0) state.selected.splice(i, 1); else state.selected.push(id);
      renderHome();
    } else if (viewablePages().some((p) => p.id === id)) {
      perfStart('Viewer', e.timeStamp);
      openViewer(id).catch((err) => toast(err.message));
    } else {
      perfStart('Editor', e.timeStamp); // still processing or failed: only the editor can show it
      openEditor(id).catch((err) => toast(err.message));
    }
  });
  $('#docs').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    const li = b?.closest('li');
    const doc = li && state.docs.find((d) => d.id === li.dataset.id);
    if (!doc) return;
    if (b.classList.contains('more')) openDocMenu(doc, b).catch((err) => toast(err.message));
    else { perfStart('PDF', e.timeStamp); openDoc(doc).catch((err) => toast(err.message)); }
  });
  $('#docMenu').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-a]');
    if (b) docAction(b.dataset.a);
  });

  // camera
  $('#camClose').addEventListener('click', closeView);
  $('#camDone').addEventListener('click', closeView);
  $('#camThumb').addEventListener('click', closeView);
  $('#camShutter').addEventListener('click', capture);
  $('#camRetake').addEventListener('click', exitReview);
  $('#camKeep').addEventListener('click', keepReview);
  $('#camWhole').addEventListener('click', () => { rv.quad = FULL.map((p) => ({ ...p })); rv.touched = true; drawOverlay(); });
  $('#camMode').addEventListener('click', () => {
    const order = ['scan', 'color', 'original'];
    settings.mode = order[(order.indexOf(settings.mode) + 1) % 3];
    saveSettings();
    updateCamButtons();
    toast(`New photos: ${MODE_LABEL[settings.mode]}`, 1500);
  });
  $('#camAuto').addEventListener('click', () => {
    settings.autoCapture = !settings.autoCapture;
    cam.autoLock = false;
    saveSettings();
    updateCamButtons();
  });
  $('#camTorch').addEventListener('click', async () => {
    cam.torch = !cam.torch;
    try { await cam.track?.applyConstraints({ advanced: [{ torch: cam.torch }] }); } catch { cam.torch = false; }
    updateCamButtons();
  });

  // editor
  $('#edBack').addEventListener('click', closeView);
  document.querySelectorAll('#edModes button').forEach((b) => b.addEventListener('click', () => {
    ed.mode = b.dataset.mode;
    updateEditorUI();
    invalidatePreview();
  }));
  $('#edAuto').addEventListener('click', async () => {
    let q = ed.page.detected;
    if (!q && edImg.naturalWidth) q = detectOnImage(edImg); // the preview is plenty for edge detection
    if (!q) { toast('No document edges found – drag the corners manually.'); return; }
    ed.quad = q.map((p) => ({ ...p }));
    drawEditor();
    invalidatePreview();
  });
  $('#edFull').addEventListener('click', () => { ed.quad = FULL.map((p) => ({ ...p })); drawEditor(); invalidatePreview(); });
  $('#edRotate').addEventListener('click', () => { ed.rotation = (ed.rotation + 90) % 360; updateEditorUI(); if (!ed.previewOn) { ed.previewOn = true; updateEditorUI(); } invalidatePreview(); });
  $('#edPreview').addEventListener('click', () => { ed.previewOn = !ed.previewOn; updateEditorUI(); invalidatePreview(); });
  $('#edSave').addEventListener('click', async () => { if (await saveEdits()) closeView(); });
  // Full-screen zoomable view of the saved result (any edits are saved first).
  $('#edView').addEventListener('click', async (e) => {
    const page = ed.page;
    if (!page || !(await saveEdits())) return;
    perfStart('Viewer', e.timeStamp);
    openViewer(page.id, true).catch((err) => toast(err.message));
  });
  async function saveEdits() {
    const page = ed.page;
    if (!page) return false;
    const unchanged = page.mode === ed.mode && (page.rotation || 0) === ed.rotation && JSON.stringify(page.quad || FULL) === JSON.stringify(ed.quad);
    if (unchanged) return true;
    // Save instantly; the full-resolution image is rebuilt in the background.
    const cached = ed.cache?.key === editKey() ? ed.cache.result : null;
    const ready = cached?.thumb ? cached : null;
    Object.assign(page, { mode: ed.mode, rotation: ed.rotation, quad: ed.quad.map((p) => ({ ...p })), rendering: true });
    try { await db.put('pages', page); } catch (e) { toast('Could not save: ' + e.message); return false; }
    rerenderPage(page, ready);
    return true;
  }
  $('#edShare').addEventListener('click', async () => {
    const blob = ed.cache?.key === editKey() ? ed.cache.result.out : ed.out;
    if (!blob) { toast('Image not ready yet.'); return; }
    const name = `page-${ed.page.id}.jpg`;
    try {
      if (canShareFile(new File([blob], name, { type: 'image/jpeg' }))) await shareFile(blob, name, 'image/jpeg');
      else downloadBlob(blob, name);
    } catch (e) { toast(e.message); }
  });
  $('#edDelete').addEventListener('click', async () => {
    if (!ed.page || !confirm('Delete this photo from the device? This cannot be undone.')) return;
    const id = ed.page.id;
    await removePages([id]);
    closeView();
  });

  // pdf dialogs
  $('#pdfCancel').addEventListener('click', () => $('#pdfDlg').close());
  $('#pdfGo').addEventListener('click', createPdf);

  // settings
  $('#btnSettings').addEventListener('click', openSettings);
  $('#setTheme').addEventListener('change', () => { settings.theme = $('#setTheme').value; saveSettings(); applyTheme(); });
  $('#setQ').addEventListener('input', () => { $('#setQv').textContent = Math.round($('#setQ').value * 100) + '%'; });
  $('#setClose').addEventListener('click', () => { readSettings(); $('#setDlg').close(); });
  $('#setDlg').addEventListener('close', readSettings);
  $('#setFolder').addEventListener('click', () => chooseFolder().catch((e) => { if (e.name !== 'AbortError') toast(e.message); }));
  $('#setFolderOff').addEventListener('click', () => forgetFolder());
  $('#setExportAll').addEventListener('click', () => exportAll().catch((e) => toast(e.message)));
  $('#folderBanner').addEventListener('click', () => reconnectFolder().catch((e) => toast(e.message)));

  // viewer
  $('#vwClose').addEventListener('click', closeView);
  $('#vwEdit').addEventListener('click', (e) => { perfStart('Editor', e.timeStamp); const it = viewerItems()[vw.idx]; if (it) openEditor(it.id, true).catch((err) => toast(err.message)); });
  $('#vwShare').addEventListener('click', () => {
    if (vw.kind === 'pdf') { if (vw.docBlob) saveDoc(vw.doc, vw.docBlob).catch((e) => toast(e.message)); }
    else shareViewerImage().catch((e) => toast(e.message));
  });
  $('#vwMore').addEventListener('click', (e) => { if (vw.doc) openDocMenu(vw.doc, e.currentTarget, vw.docBlob).catch((err) => toast(err.message)); });
  bindViewerGestures();
}

async function init() {
  history.replaceState({ view: 'home' }, '');
  applyTheme();
  bind();
  renderHome();
  try {
    const [pages, docs] = await Promise.all([db.getAll('pages'), db.getAll('docs')]);
    state.pages = pages.sort((a, b) => b.created - a.created);
    state.docs = docs.sort((a, b) => b.created - a.created);
    createdSeq = state.pages[0]?.created || 0;
  } catch (e) {
    toast('Could not open storage: ' + (e.message || e), 5000);
  }
  renderHome();
  perfStart('Launch', 0); perfEnd('Launch');
  loadFolder();
  for (const p of state.pages) {
    if (p.pending) enqueue(() => processPage(p)).catch((e) => { p.error = e.message; }).finally(() => updateTile(p));
    else if (p.rendering) rerenderPage(p);
  }
  const devHost = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && !location.search.includes('sw');
  if ('serviceWorker' in navigator && location.protocol !== 'file:' && !devHost) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}
init();
