// Lightweight document edge detection (no OpenCV), designed for small frames
// (~320px). Returns { quad: [{x,y} x4 normalized 0..1, TL,TR,BR,BL], score } or null.
//
// Two complementary strategies produce candidates; the best-scoring one wins:
//  1. Regions enclosed by strong edges (works for paper on any background with contrast).
//  2. Bright regions via Otsu threshold (paper is usually lighter than the desk).
// Each candidate region's convex hull is reduced to the 4 most significant
// corners and validated for being a plausible (perspective) rectangle.

export function detectDocument(rgba, w, h) {
  const n = w * h;
  const gray = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) gray[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  const g = blur(blur(gray, w, h, 2), w, h, 1);
  const cands = [];

  // 1) regions enclosed by edges
  const mag = sobel(g, w, h);
  const t = edgeThreshold(mag);
  let edge = new Uint8Array(n);
  for (let i = 0; i < n; i++) edge[i] = mag[i] > t ? 1 : 0;
  edge = dilate(edge, w, h);
  const free = new Uint8Array(n);
  for (let i = 0; i < n; i++) free[i] = edge[i] ^ 1;
  regions(free, w, h, false, 1.5, cands);

  // 2) bright regions
  const th = otsu(g);
  const bright = new Uint8Array(n);
  for (let i = 0; i < n; i++) bright[i] = g[i] > th ? 1 : 0;
  regions(bright, w, h, true, 0.5, cands);

  if (!cands.length) return null;
  cands.sort((a, b) => b.score - a.score);
  return cands[0];
}

function blur(src, w, h, r) {
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h), d = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    let s = 0;
    for (let x = -r; x <= r; x++) s += src[o + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[o + x] = s / d;
      s += src[o + Math.min(w - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = s / d;
      s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
  return out;
}

function sobel(g, w, h) {
  const m = new Uint16Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const a = g[i - w - 1], b = g[i - w], c = g[i - w + 1];
      const d = g[i - 1], f = g[i + 1];
      const p = g[i + w - 1], q = g[i + w], r = g[i + w + 1];
      const gx = c + 2 * f + r - a - 2 * d - p;
      const gy = p + 2 * q + r - a - 2 * b - c;
      m[i] = Math.abs(gx) + Math.abs(gy);
    }
  }
  return m;
}

function edgeThreshold(mag) {
  const hist = new Uint32Array(2048);
  for (let i = 0; i < mag.length; i++) hist[Math.min(2047, mag[i])]++;
  const target = mag.length * 0.1;
  let acc = 0, v = 2047;
  for (; v > 0; v--) { acc += hist[v]; if (acc >= target) break; }
  return Math.min(120, Math.max(30, v));
}

function dilate(m, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let dy = -1; dy <= 1 && !v; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < w && m[yy * w + xx]) { v = 1; break; }
        }
      }
      out[y * w + x] = v;
    }
  }
  return out;
}

function otsu(g) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < g.length; i++) hist[g[i]]++;
  const total = g.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, th = 127;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > best) { best = v; th = i; }
  }
  return th;
}

function regions(mask, w, h, allowBorder, grow, out) {
  const n = w * h;
  const labels = new Int32Array(n);
  const stack = new Int32Array(n);
  const minArea = n * 0.06;
  const comps = [];
  let lab = 0;
  for (let s = 0; s < n; s++) {
    if (!mask[s] || labels[s]) continue;
    lab++;
    let sp = 0;
    stack[sp++] = s;
    labels[s] = lab;
    let area = 0, x0 = w, x1 = 0, y0 = h, y1 = 0, border = 0;
    while (sp) {
      const p = stack[--sp];
      area++;
      const y = (p / w) | 0, x = p - y * w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border++;
      let q;
      if (x > 0 && mask[(q = p - 1)] && !labels[q]) { labels[q] = lab; stack[sp++] = q; }
      if (x < w - 1 && mask[(q = p + 1)] && !labels[q]) { labels[q] = lab; stack[sp++] = q; }
      if (y > 0 && mask[(q = p - w)] && !labels[q]) { labels[q] = lab; stack[sp++] = q; }
      if (y < h - 1 && mask[(q = p + w)] && !labels[q]) { labels[q] = lab; stack[sp++] = q; }
    }
    if (area >= minArea) comps.push({ lab, area, x0, x1, y0, y1, border });
  }
  comps.sort((a, b) => b.area - a.area);
  for (const c of comps.slice(0, 3)) {
    if (c.border > (w + h) * (allowBorder ? 0.2 : 0.05)) continue;
    if (c.x0 === 0 && c.y0 === 0 && c.x1 === w - 1 && c.y1 === h - 1) continue;
    // Boundary samples: extreme pixels of every row and every column.
    const pts = [];
    for (let y = c.y0; y <= c.y1; y++) {
      const o = y * w;
      let a = -1, b = -1;
      for (let x = c.x0; x <= c.x1; x++) if (labels[o + x] === c.lab) { if (a < 0) a = x; b = x; }
      if (a >= 0) { pts.push([a, y + 0.5]); pts.push([b + 1, y + 0.5]); }
    }
    for (let x = c.x0; x <= c.x1; x++) {
      let a = -1, b = -1;
      for (let y = c.y0; y <= c.y1; y++) if (labels[y * w + x] === c.lab) { if (a < 0) a = y; b = y; }
      if (a >= 0) { pts.push([x + 0.5, a]); pts.push([x + 0.5, b + 1]); }
    }
    const hull = convexHull(pts.slice());
    if (hull.length < 4) continue;
    const hA = polyArea(hull);
    if (hA <= 0 || c.area / hA < 0.4) continue;
    let q = reduce(hull, 4);
    const qA = polyArea(q);
    if (qA / hA < 0.85) continue;
    q = orderQuad(refine(q, pts, Math.hypot(w, h)));
    if (!anglesOk(q)) continue;
    const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4;
    const cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
    q = q.map(([x, y]) => {
      const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy) || 1;
      return [clamp(x + (dx / d) * grow * 1.4, 0, w), clamp(y + (dy / d) * grow * 1.4, 0, h)];
    });
    let score = (qA / n) * (qA / hA);
    if (c.border > 0) score *= 0.8;
    out.push({ quad: q.map(([x, y]) => ({ x: x / w, y: y / h })), score });
  }
}

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

function convexHull(pts) {
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

function polyArea(p) {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i], b = p[(i + 1) % p.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s) / 2;
}

// Visvalingam–Whyatt: drop the vertex that contributes the least area until k remain.
function reduce(poly, k) {
  const p = poly.slice();
  while (p.length > k) {
    let mi = 0, ma = Infinity;
    for (let i = 0; i < p.length; i++) {
      const a = p[(i - 1 + p.length) % p.length], b = p[i], c = p[(i + 1) % p.length];
      const ar = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]));
      if (ar < ma) { ma = ar; mi = i; }
    }
    p.splice(mi, 1);
  }
  return p;
}

// Fit a straight line to the boundary samples along each side (ignoring the
// corner regions, which are often rounded/blurred) and intersect neighbours.
function refine(q, pts, diag) {
  const tol = Math.max(2, diag * 0.02);
  const lines = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    let n = 0, sx = 0, sy = 0;
    const sel = [];
    for (const p of pts) {
      const px = p[0] - a[0], py = p[1] - a[1];
      const t = (px * ux + py * uy) / len;
      if (t < 0.12 || t > 0.88) continue;
      if (Math.abs(px * uy - py * ux) > tol) continue;
      sel.push(p); sx += p[0]; sy += p[1]; n++;
    }
    if (n < 6) { lines.push({ cx: a[0], cy: a[1], ux, uy }); continue; }
    const cx = sx / n, cy = sy / n;
    let sxx = 0, syy = 0, sxy = 0;
    for (const p of sel) { const ex = p[0] - cx, ey = p[1] - cy; sxx += ex * ex; syy += ey * ey; sxy += ex * ey; }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let lx = Math.cos(ang), ly = Math.sin(ang);
    if (lx * ux + ly * uy < 0) { lx = -lx; ly = -ly; }
    lines.push({ cx, cy, ux: lx, uy: ly });
  }
  const out = [];
  for (let i = 0; i < 4; i++) {
    const l1 = lines[(i + 3) % 4], l2 = lines[i];
    const den = l1.ux * l2.uy - l1.uy * l2.ux;
    let p = q[i];
    if (Math.abs(den) > 1e-6) {
      const t = ((l2.cx - l1.cx) * l2.uy - (l2.cy - l1.cy) * l2.ux) / den;
      const cand = [l1.cx + l1.ux * t, l1.cy + l1.uy * t];
      if (Math.hypot(cand[0] - p[0], cand[1] - p[1]) < diag * 0.08) p = cand;
    }
    out.push(p);
  }
  return out;
}

// Order as TL, TR, BR, BL (clockwise on screen).
function orderQuad(q) {
  let s = 0;
  for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; s += a[0] * b[1] - b[0] * a[1]; }
  if (s < 0) q = q.slice().reverse();
  let start = 0;
  for (let i = 1; i < 4; i++) if (q[i][0] + q[i][1] < q[start][0] + q[start][1]) start = i;
  return [0, 1, 2, 3].map((i) => q[(start + i) % 4]);
}

function anglesOk(q) {
  for (let i = 0; i < 4; i++) {
    const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
    const v1x = a[0] - b[0], v1y = a[1] - b[1], v2x = c[0] - b[0], v2y = c[1] - b[1];
    const cos = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) || 1);
    const ang = (Math.acos(clamp(cos, -1, 1)) * 180) / Math.PI;
    if (ang < 30 || ang > 150) return false;
  }
  return true;
}
