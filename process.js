// Pixel processing: perspective correction, B&W "scanner" filter, color cleanup, rotation.
// Pure functions on RGBA buffers so they can run in a Web Worker or on the main thread.

export function processImage({ data, w, h, quad, mode, rotation = 0, maxSide = 3200 }) {
  let px = new Uint8ClampedArray(data), W = w, H = h;
  if (quad && mode !== 'original') ({ px, W, H } = warp(px, w, h, quad, maxSide));
  if (mode === 'scan') scanFilter(px, W, H);
  else if (mode === 'color') colorEnhance(px, W, H);
  if (rotation) ({ px, W, H } = rotate(px, W, H, rotation));
  return { data: px.buffer, w: W, h: H };
}

// Solve for the 3x3 homography mapping `from` points onto `to` points (4 each).
export function homography(from, to) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = from[i], X = to[i].x, Y = to[i].y;
    A.push([x, y, 1, 0, 0, 0, -x * X, -y * X]); b.push(X);
    A.push([0, 0, 0, x, y, 1, -x * Y, -y * Y]); b.push(Y);
  }
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    const d = A[c][c] || 1e-12;
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / d;
      if (!f) continue;
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const hh = b.map((v, i) => v / A[i][i]);
  hh.push(1);
  return hh;
}

function warp(src, sw, sh, q, maxSide) {
  const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  let W = Math.max(d(q[0], q[1]), d(q[3], q[2]));
  let H = Math.max(d(q[0], q[3]), d(q[1], q[2]));
  const s = Math.min(1, maxSide / Math.max(W, H));
  W = Math.max(8, Math.round(W * s));
  H = Math.max(8, Math.round(H * s));
  const m = homography([{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }], q);
  const out = new Uint8ClampedArray(W * H * 4);
  const xmax = sw - 1.001, ymax = sh - 1.001, row = sw * 4;
  let o = 0;
  for (let v = 0; v < H; v++) {
    const vy = v + 0.5;
    for (let u = 0; u < W; u++) {
      const ux = u + 0.5;
      const den = m[6] * ux + m[7] * vy + 1;
      let x = (m[0] * ux + m[1] * vy + m[2]) / den - 0.5;
      let y = (m[3] * ux + m[4] * vy + m[5]) / den - 0.5;
      x = x < 0 ? 0 : x > xmax ? xmax : x;
      y = y < 0 ? 0 : y > ymax ? ymax : y;
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
      const i = (y0 * sw + x0) * 4, j = i + row;
      const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
      out[o] = src[i] * w00 + src[i + 4] * w10 + src[j] * w01 + src[j + 4] * w11;
      out[o + 1] = src[i + 1] * w00 + src[i + 5] * w10 + src[j + 1] * w01 + src[j + 5] * w11;
      out[o + 2] = src[i + 2] * w00 + src[i + 6] * w10 + src[j + 2] * w01 + src[j + 6] * w11;
      out[o + 3] = 255;
      o += 4;
    }
  }
  return { px: out, W, H };
}

// Adaptive "scanner" look: divide by the local background brightness so shadows and
// uneven lighting disappear, then map to black ink on pure white paper.
export function scanFilter(px, W, H) {
  const n = W * H;
  const g = new Uint8Array(n);
  const hist = new Uint32Array(256);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const v = (px[j] * 77 + px[j + 1] * 150 + px[j + 2] * 29) >> 8;
    g[i] = v;
    hist[v]++;
  }
  let acc = 0, bg = 255;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.1) { bg = v; break; } }
  const hardBlack = bg * 0.33;

  const r = Math.max(10, Math.round(Math.max(W, H) / 32));
  const IW = W + 1;
  const I = new Uint32Array(IW * (H + 1));
  for (let y = 0; y < H; y++) {
    let rs = 0;
    const o = y * W, io = (y + 1) * IW, ip = y * IW;
    for (let x = 0; x < W; x++) {
      rs += g[o + x];
      I[io + x + 1] = I[ip + x + 1] + rs;
    }
  }
  const lo = 0.6, hi = 0.86, k = 255 / (hi - lo);
  for (let y = 0; y < H; y++) {
    const ya = Math.max(0, y - r), yb = Math.min(H, y + r + 1);
    const ra = ya * IW, rb = yb * IW, dy = yb - ya;
    for (let x = 0; x < W; x++) {
      const xa = Math.max(0, x - r), xb = Math.min(W, x + r + 1);
      const sum = I[rb + xb] - I[ra + xb] - I[rb + xa] + I[ra + xa];
      const mean = sum / ((xb - xa) * dy) || 1;
      const i = y * W + x;
      const v = g[i];
      let out;
      if (v < hardBlack) out = 0;
      else {
        out = (v / mean - lo) * k;
        out = out < 0 ? 0 : out > 255 ? 255 : out;
      }
      const j = i * 4;
      px[j] = px[j + 1] = px[j + 2] = out;
      px[j + 3] = 255;
    }
  }
}

// Gentle auto-levels for color mode (keeps colors, brightens dull paper).
export function colorEnhance(px, W, H) {
  const n = W * H;
  const hist = new Uint32Array(256);
  for (let j = 0; j < px.length; j += 4) hist[(px[j] * 77 + px[j + 1] * 150 + px[j + 2] * 29) >> 8]++;
  let acc = 0, lo = 0, hi = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.005) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.02) { hi = v; break; } }
  lo = Math.min(lo, 60);
  hi = Math.max(hi, 170);
  if (hi - lo < 40) return;
  const k = 255 / (hi - lo);
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) lut[v] = (v - lo) * k;
  for (let j = 0; j < px.length; j += 4) {
    px[j] = lut[px[j]];
    px[j + 1] = lut[px[j + 1]];
    px[j + 2] = lut[px[j + 2]];
  }
}

// Rotate clockwise by 90/180/270 degrees.
export function rotate(px, W, H, deg) {
  deg = ((deg % 360) + 360) % 360;
  if (!deg) return { px, W, H };
  const src = new Uint32Array(px.buffer, px.byteOffset, W * H);
  const nW = deg === 180 ? W : H, nH = deg === 180 ? H : W;
  const out = new Uint32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = src[y * W + x];
      if (deg === 90) out[x * nW + (H - 1 - y)] = v;
      else if (deg === 180) out[(H - 1 - y) * W + (W - 1 - x)] = v;
      else out[(W - 1 - x) * nW + y] = v;
    }
  }
  return { px: new Uint8ClampedArray(out.buffer), W: nW, H: nH };
}
