/* Image pipeline worker: analysis, preparation (deblock + edge-preserving denoise),
 * classic Lanczos-3 upscaling, fidelity lock for AI tiles, detail/sharpen, lighting,
 * colour and encoding. All deterministic. Messages: {id, op, ...} -> {id, ok, ...}. */
'use strict';

let W = 0, H = 0, src = null;      // original RGBA8
let P = null;                       // prepared planes [R,G,B] Float32 at input size
let B = null, BW = 0, BH = 0;       // low-frequency luma (lighting base), downsampled
let S = 1, OW = 0, OH = 0;          // output scale and size
let U = null;                       // upscaled RGBA8 (pre-finish)
let F = null;                       // finished RGBA8
let rawKey = '';
let fid = 1;                        // fidelity lock strength
let mix = 1, LW = null;             // AI strength (blend with Lanczos) and Lanczos weights

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const post = (id, msg, tr) => self.postMessage(Object.assign({ id, ok: true }, msg), tr || []);
const progress = (id, stage, p, note) => self.postMessage({ id, progress: true, stage, p, note });

/* ---------- helpers ---------- */
// mean box filter with edge-aware counts (radius r), planar Float32
function boxMean(a, w, h, r, out) {
  const tmp = new Float32Array(w * h); out = out || new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const o = y * w; let s = 0, n = 0;
    for (let x = 0; x <= Math.min(r, w - 1); x++) { s += a[o + x]; n++; }
    for (let x = 0; x < w; x++) {
      tmp[o + x] = s / n;
      const add = x + r + 1, rem = x - r;
      if (add < w) { s += a[o + add]; n++; }
      if (rem >= 0) { s -= a[o + rem]; n--; }
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let y = 0; y <= Math.min(r, h - 1); y++) { s += tmp[y * w + x]; n++; }
    for (let y = 0; y < h; y++) {
      out[y * w + x] = s / n;
      const add = y + r + 1, rem = y - r;
      if (add < h) { s += tmp[add * w + x]; n++; }
      if (rem >= 0) { s -= tmp[rem * w + x]; n--; }
    }
  }
  return out;
}

// self-guided filter (He et al.), edge preserving smoothing
function guided(I, w, h, r, eps) {
  const n = w * h, II = new Float32Array(n);
  for (let i = 0; i < n; i++) II[i] = I[i] * I[i];
  const mI = boxMean(I, w, h, r), mII = boxMean(II, w, h, r);
  const a = II, b = new Float32Array(n);
  for (let i = 0; i < n; i++) { const v = mII[i] - mI[i] * mI[i]; const ai = v / (v + eps); a[i] = ai; b[i] = mI[i] - ai * mI[i]; }
  const ma = boxMean(a, w, h, r, mII), mb = boxMean(b, w, h, r, mI);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = ma[i] * I[i] + mb[i];
  return out;
}

function gaussKernel(sigma) {
  const r = Math.max(1, Math.ceil(sigma * 3)), k = new Float32Array(2 * r + 1); let s = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); s += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  return k;
}
function convSep(a, w, h, k) {
  const r = (k.length - 1) >> 1, tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) { const o = y * w; for (let x = 0; x < w; x++) { let s = 0; for (let i = -r; i <= r; i++) { const xx = x + i < 0 ? 0 : x + i >= w ? w - 1 : x + i; s += k[i + r] * a[o + xx]; } tmp[o + x] = s; } }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let i = -r; i <= r; i++) { const yy = y + i < 0 ? 0 : y + i >= h ? h - 1 : y + i; s += k[i + r] * tmp[yy * w + x]; } out[y * w + x] = s; }
  return out;
}
// separable min and max over radius r
function minMax(a, w, h, r) {
  const n = w * h, mn = new Float32Array(n), mx = new Float32Array(n), t1 = new Float32Array(n), t2 = new Float32Array(n);
  for (let y = 0; y < h; y++) { const o = y * w; for (let x = 0; x < w; x++) { let lo = 9, hi = -9; for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) { const v = a[o + i]; if (v < lo) lo = v; if (v > hi) hi = v; } t1[o + x] = lo; t2[o + x] = hi; } }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let lo = 9, hi = -9; for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r); j++) { const i = j * w + x; if (t1[i] < lo) lo = t1[i]; if (t2[i] > hi) hi = t2[i]; } mn[y * w + x] = lo; mx[y * w + x] = hi; }
  return [mn, mx];
}

/* ---------- 1. analysis ---------- */
function analyze() {
  const n = W * H, Y = new Float32Array(n);
  let sumY = 0, sat = 0, shadows = 0, highs = 0, neon = 0;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const r = src[j] / 255, g = src[j + 1] / 255, b = src[j + 2] / 255, y = luma(r, g, b);
    Y[i] = y * 255; sumY += y;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), s = mx > 0 ? (mx - mn) / mx : 0;
    sat += s; if (y < 0.12) shadows++; if (y > 0.92) highs++; if (s > 0.6 && mx > 0.75) neon++;
  }
  const meanY = sumY / n;
  // noise: Immerkaer (1996) on non-edge pixels; edges via Sobel above the 80th percentile
  const hist = new Uint32Array(1024), G = new Float32Array(n);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    const gx = Y[i - W + 1] + 2 * Y[i + 1] + Y[i + W + 1] - Y[i - W - 1] - 2 * Y[i - 1] - Y[i + W - 1];
    const gy = Y[i + W - 1] + 2 * Y[i + W] + Y[i + W + 1] - Y[i - W - 1] - 2 * Y[i - W] - Y[i - W + 1];
    const g = Math.abs(gx) + Math.abs(gy); G[i] = g; hist[Math.min(1023, g | 0)]++;
  }
  let acc = 0, thr = 1023; const tot = (W - 2) * (H - 2), want = tot * 0.8;
  for (let i = 0; i < 1024; i++) { acc += hist[i]; if (acc >= want) { thr = i; break; } }
  let ns = 0, nn = 0, lap = 0, lap2 = 0, edges = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    const l4 = Y[i - 1] + Y[i + 1] + Y[i - W] + Y[i + W] - 4 * Y[i];
    lap += l4; lap2 += l4 * l4;
    if (G[i] > 60) edges++;
    if (G[i] <= thr) {
      const m = Y[i - W - 1] - 2 * Y[i - W] + Y[i - W + 1] - 2 * Y[i - 1] + 4 * Y[i] - 2 * Y[i + 1] + Y[i + W - 1] - 2 * Y[i + W] + Y[i + W + 1];
      ns += Math.abs(m); nn++;
    }
  }
  const noise = nn ? Math.sqrt(Math.PI / 2) * ns / (6 * nn) : 0;
  const lapVar = lap2 / tot - (lap / tot) ** 2;
  // JPEG blockiness: steps across 8px grid lines vs elsewhere
  let bd = 0, bn = 0, od = 0, on = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W - 1; x++) { const d = Math.abs(Y[y * W + x + 1] - Y[y * W + x]); if (d > 40) continue; if (x % 8 === 7) { bd += d; bn++; } else { od += d; on++; } }
  for (let y = 0; y < H - 1; y++) for (let x = 0; x < W; x++) { const d = Math.abs(Y[(y + 1) * W + x] - Y[y * W + x]); if (d > 40) continue; if (y % 8 === 7) { bd += d; bn++; } else { od += d; on++; } }
  const blockiness = bn && on && od > 0 ? (bd / bn) / (od / on) : 1;
  const r = {
    width: W, height: H, megapixels: n / 1e6, meanLuma: meanY, shadows: shadows / n, highlights: highs / n,
    saturation: sat / n, neon: neon / n, noise, blockiness, sharpness: lapVar, edgeDensity: edges / tot,
  };
  r.lighting = meanY < 0.2 ? 'night' : meanY < 0.33 ? 'dark' : meanY > 0.6 ? 'bright' : 'balanced';
  r.suggest = (r.lighting === 'night' || (r.lighting === 'dark' && r.neon > 0.004)) ? 'night'
    : (noise > 5 || blockiness > 1.25) ? 'clean' : 'natural';
  return r;
}

/* ---------- 2. preparation ---------- */
function deblock(c, w, h, strength) {
  const t = 0.06 * strength;
  const f = (i0, step, count, stride, lines, lineStride) => {
    for (let L = 0; L < lines; L++) for (let k = 8; k < count; k += 8) {
      const q0 = L * lineStride + k * stride, p0 = q0 - stride, p1 = p0 - stride, q1 = q0 + stride;
      if (k + 1 >= count) continue;
      const d = c[q0] - c[p0];
      if (Math.abs(d) < t && Math.abs(c[p1] - c[p0]) < t / 2 && Math.abs(c[q1] - c[q0]) < t / 2) {
        c[p0] += d / 3; c[q0] -= d / 3; c[p1] += d / 6; c[q1] -= d / 6;
      }
    }
  };
  f(0, 1, w, 1, h, w);   // vertical grid lines
  f(0, w, h, w, w, 1);   // horizontal grid lines
}

function prepare(st, id) {
  const n = W * H;
  let R = new Float32Array(n), G = new Float32Array(n), Bc = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) { R[i] = src[j] / 255; G[i] = src[j + 1] / 255; Bc[i] = src[j + 2] / 255; }
  progress(id, 'prep', 0.2);
  if (st.deblock) for (const c of [R, G, Bc]) deblock(c, W, H, st.deblock);
  // denoise in YCbCr: luma gently, chroma more (JPEG chroma noise is the worst offender)
  const dl = st.denoisePre; // 0..3
  if (dl > 0) {
    const Y = new Float32Array(n), Cb = new Float32Array(n), Cr = new Float32Array(n);
    for (let i = 0; i < n; i++) { const y = luma(R[i], G[i], Bc[i]); Y[i] = y; Cb[i] = Bc[i] - y; Cr[i] = R[i] - y; }
    const ey = [0, 0.012, 0.022, 0.035][dl], rr = dl > 2 ? 3 : 2;
    const Y2 = guided(Y, W, H, rr, ey * ey); progress(id, 'prep', 0.5);
    const Cb2 = guided(Cb, W, H, rr + 1, (ey * 2) ** 2), Cr2 = guided(Cr, W, H, rr + 1, (ey * 2) ** 2);
    const keep = [1, 0.35, 0.2, 0.1][dl]; // retain a little original luma texture
    for (let i = 0; i < n; i++) {
      const y = Y2[i] + keep * (Y[i] - Y2[i]), cb = Cb2[i], cr = Cr2[i];
      const r = cr + y, b = cb + y, g = (y - 0.2126 * r - 0.0722 * b) / 0.7152;
      R[i] = clamp01(r); G[i] = clamp01(g); Bc[i] = clamp01(b);
    }
  }
  P = [R, G, Bc];
  progress(id, 'prep', 0.8);
  // lighting base: heavily blurred luma, kept small
  const f = Math.max(1, Math.round(Math.max(W, H) / 480));
  BW = Math.ceil(W / f); BH = Math.ceil(H / f);
  const small = new Float32Array(BW * BH), cnt = new Float32Array(BW * BH);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x, k = ((y / f) | 0) * BW + ((x / f) | 0); small[k] += luma(R[i], G[i], Bc[i]); cnt[k]++; }
  for (let i = 0; i < small.length; i++) small[i] /= cnt[i];
  const br = Math.max(2, Math.round(Math.max(BW, BH) / 60));
  B = boxMean(boxMean(boxMean(small, BW, BH, br), BW, BH, br), BW, BH, br);
  const out = new Uint8Array(n * 4);
  for (let i = 0, j = 0; i < n; i++, j += 4) { out[j] = R[i] * 255 + 0.5; out[j + 1] = G[i] * 255 + 0.5; out[j + 2] = Bc[i] * 255 + 0.5; out[j + 3] = 255; }
  return out;
}

/* ---------- 3a. classic upscaling: Lanczos-3 with anti-ringing ---------- */
function lanczosWeights(inN, outN, s) {
  const taps = 6, idx = new Int32Array(outN * taps), wt = new Float32Array(outN * taps), near = new Int32Array(outN * 2);
  const L = (x) => { if (x === 0) return 1; if (x <= -3 || x >= 3) return 0; const px = Math.PI * x; return 3 * Math.sin(px) * Math.sin(px / 3) / (px * px); };
  for (let o = 0; o < outN; o++) {
    const c = (o + 0.5) / s - 0.5, f = Math.floor(c); let sum = 0;
    for (let t = 0; t < taps; t++) { const i = f - 2 + t, w = L(c - i); idx[o * taps + t] = i < 0 ? 0 : i >= inN ? inN - 1 : i; wt[o * taps + t] = w; sum += w; }
    for (let t = 0; t < taps; t++) wt[o * taps + t] /= sum;
    near[o * 2] = Math.min(inN - 1, Math.max(0, f)); near[o * 2 + 1] = Math.min(inN - 1, Math.max(0, f + 1));
  }
  return { idx, wt, near, taps };
}
function lanczosUp(id) {
  const ar = 0.85, hx = lanczosWeights(W, OW, S), vy = lanczosWeights(H, OH, S);
  const tmp = new Float32Array(OW * H);
  for (let ch = 0; ch < 3; ch++) {
    const a = P[ch];
    for (let y = 0; y < H; y++) {
      const ro = y * W, to = y * OW;
      for (let x = 0; x < OW; x++) {
        let v = 0; for (let t = 0; t < 6; t++) v += hx.wt[x * 6 + t] * a[ro + hx.idx[x * 6 + t]];
        const p = a[ro + hx.near[x * 2]], q = a[ro + hx.near[x * 2 + 1]], lo = p < q ? p : q, hi = p < q ? q : p;
        const c = v < lo ? lo : v > hi ? hi : v; tmp[to + x] = v + ar * (c - v);
      }
    }
    for (let y = 0; y < OH; y++) {
      const n0 = vy.near[y * 2] * OW, n1 = vy.near[y * 2 + 1] * OW;
      for (let x = 0; x < OW; x++) {
        let v = 0; for (let t = 0; t < 6; t++) v += vy.wt[y * 6 + t] * tmp[vy.idx[y * 6 + t] * OW + x];
        const p = tmp[n0 + x], q = tmp[n1 + x], lo = p < q ? p : q, hi = p < q ? q : p;
        const c = v < lo ? lo : v > hi ? hi : v; v += ar * (c - v);
        U[(y * OW + x) * 4 + ch] = v * 255 + 0.5;
      }
      if ((y & 63) === 0) progress(id, 'upscale', (ch + y / OH) / 3);
    }
  }
  for (let i = 3; i < U.length; i += 4) U[i] = 255;
}

/* ---------- 3b. AI tile intake + 4. fidelity lock (low-pass back-projection) ---------- */
function aiTile(t) {
  const f = 4 / S, tw = t.w * S, th = t.h * S, n = tw * th, d = t.data, sw = t.w * 4;
  const O = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  // area-downsample the x4 network output to the chosen scale
  const inv = 1 / (f * f * 255);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    let r = 0, g = 0, b = 0;
    for (let j = 0; j < f; j++) { let k = ((y * f + j) * sw + x * f) * 4; for (let i = 0; i < f; i++, k += 4) { r += d[k]; g += d[k + 1]; b += d[k + 2]; } }
    const o = y * tw + x; O[0][o] = r * inv; O[1][o] = g * inv; O[2][o] = b * inv;
  }
  // AI strength below 1: blend toward a Lanczos-3 upscale of the same region
  if (mix < 1) {
    for (let ch = 0; ch < 3; ch++) {
      const o = O[ch], Pc = P[ch];
      for (let y = 0; y < th; y++) {
        const gy = t.y * S + y;
        for (let x = 0; x < tw; x++) {
          const gx = t.x * S + x; let v = 0;
          if (S === 1) v = Pc[gy * W + gx];
          else for (let j = 0; j < 6; j++) { const wy = LW.v.wt[gy * 6 + j], row = LW.v.idx[gy * 6 + j] * W; let h = 0; for (let i = 0; i < 6; i++) h += LW.h.wt[gx * 6 + i] * Pc[row + LW.h.idx[gx * 6 + i]]; v += wy * h; }
          o[y * tw + x] = v + mix * (o[y * tw + x] - v);
        }
      }
    }
  }
  // back-project the low-passed residual against the prepared original, so every
  // region of the result averages back to the original: the network may refine
  // edges and texture, but cannot move shapes, shift colours or invent structure.
  if (fid > 0) {
    const m = t.w * t.h, k = gaussKernel(0.8), s2 = 1 / (S * S);
    for (let it = 0; it < 2; it++) for (let ch = 0; ch < 3; ch++) {
      const o = O[ch], R = new Float32Array(m), Pc = P[ch];
      for (let y = 0; y < t.h; y++) for (let x = 0; x < t.w; x++) {
        let s = 0; for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) s += o[(y * S + j) * tw + x * S + i];
        R[y * t.w + x] = Pc[(t.y + y) * W + t.x + x] - s * s2;
      }
      const Rl = convSep(R, t.w, t.h, k);
      for (let y = 0; y < th; y++) {
        const sy = Math.min(t.h - 1, Math.max(0, (y + 0.5) / S - 0.5)), y0 = sy | 0, y1 = Math.min(t.h - 1, y0 + 1), fy = sy - y0;
        for (let x = 0; x < tw; x++) {
          const sx = Math.min(t.w - 1, Math.max(0, (x + 0.5) / S - 0.5)), x0 = sx | 0, x1 = Math.min(t.w - 1, x0 + 1), fx = sx - x0;
          const v = (Rl[y0 * t.w + x0] * (1 - fx) + Rl[y0 * t.w + x1] * fx) * (1 - fy) + (Rl[y1 * t.w + x0] * (1 - fx) + Rl[y1 * t.w + x1] * fx) * fy;
          o[y * tw + x] += fid * v;
        }
      }
    }
  }
  // write only the tile core (the caller's margin is context for the residual blur)
  const cx0 = t.cx - t.x, cy0 = t.cy - t.y;
  for (let y = cy0 * S; y < (cy0 + t.ch) * S; y++) for (let x = cx0 * S; x < (cx0 + t.cw) * S; x++) {
    const o = y * tw + x, k = ((t.y * S + y) * OW + t.x * S + x) * 4;
    U[k] = clamp01(O[0][o]) * 255 + 0.5; U[k + 1] = clamp01(O[1][o]) * 255 + 0.5; U[k + 2] = clamp01(O[2][o]) * 255 + 0.5; U[k + 3] = 255;
  }
}

/* ---------- 5. detail, sharpening, lighting, colour (in row bands) ---------- */
function finish(st, id) {
  F = new Uint8ClampedArray(OW * OH * 4);
  const sigma = 0.45 + 0.3 * S;                              // detail scale follows the upscale
  const kS = gaussKernel(sigma), rm = Math.max(2, Math.round(2.5 * S)), rr = Math.max(1, Math.round(S / 2));
  const pad = Math.max((kS.length >> 1), 2 * rm, rr) + 2, band = 128;
  const sharp = st.sharpAmt, det = st.detailAmt, lc = st.localContrast, lift = st.shadowLift, night = st.nightLift;
  const vib = st.vibrance, curve = st.contrast, split = st.splitTone;
  const thr = st.sharpThreshold;
  for (let y0 = 0; y0 < OH; y0 += band) {
    const y1 = Math.min(OH, y0 + band), ya = Math.max(0, y0 - pad), yb = Math.min(OH, y1 + pad), bh = yb - ya, n = OW * bh;
    const L = new Float32Array(n);
    for (let i = 0, k = ya * OW * 4; i < n; i++, k += 4) L[i] = luma(U[k], U[k + 1], U[k + 2]) / 255;
    const Lb = sharp > 0 ? convSep(L, OW, bh, kS) : L;
    const Lm = det > 0 ? boxMean(boxMean(L, OW, bh, rm), OW, bh, rm) : L;
    const [mn, mx] = sharp > 0 || det > 0 ? minMax(L, OW, bh, rr) : [L, L];
    for (let y = y0; y < y1; y++) {
      const by = (y + 0.5) / OH * BH - 0.5, b0 = Math.max(0, Math.min(BH - 1, by | 0)), b1 = Math.min(BH - 1, b0 + 1), fy = Math.max(0, Math.min(1, by - b0));
      for (let x = 0; x < OW; x++) {
        const i = (y - ya) * OW + x, k = (y * OW + x) * 4, l = L[i];
        let v = l;
        if (sharp > 0) {
          let d = l - Lb[i]; const a = d < 0 ? -d : d;
          if (a < thr) d *= a / thr;                          // leave flat areas / noise alone
          v += sharp * d;
        }
        if (det > 0) { let d = l - Lm[i]; d = d / (1 + Math.abs(d) * 4); v += det * d; }
        if (sharp > 0 || det > 0) {                          // halo guard: never beyond the local range
          const lo = mn[i] - 0.004, hi = mx[i] + 0.004;
          v = v < lo ? lo : v > hi ? hi : v;
        }
        if (lc > 0 || lift > 0 || night > 0) {
          const bx = (x + 0.5) / OW * BW - 0.5, a0 = Math.max(0, Math.min(BW - 1, bx | 0)), a1 = Math.min(BW - 1, a0 + 1), fx = Math.max(0, Math.min(1, bx - a0));
          const base = (B[b0 * BW + a0] * (1 - fx) + B[b0 * BW + a1] * fx) * (1 - fy) + (B[b1 * BW + a0] * (1 - fx) + B[b1 * BW + a1] * fx) * fy;
          if (lc > 0) { let d = v - base; d = d / (1 + Math.abs(d) * 2); v += lc * d; }
          if (lift > 0) { const c = v < 0 ? 0 : v > 1 ? 1 : v; v += lift * 4 * c * (1 - c) * (1 - c); }
          if (night > 0) { const t = Math.max(0, Math.min(1, (0.4 - base) / 0.35)); const g = t * t * (3 - 2 * t); v += night * g * v * (1 - v) * 1.6; }
        }
        if (curve > 0) { const c = v < 0 ? 0 : v > 1 ? 1 : v; v += curve * (c - 0.5) * c * (1 - c) * 4; }
        // apply luma change keeping hue: multiplicative in mids, additive near black
        let r = U[k] / 255, g = U[k + 1] / 255, b = U[k + 2] / 255;
        const dv = v - l;
        if (dv !== 0) {
          const ratio = l > 0.002 ? v / l : 1, wm = Math.min(1, l / 0.06);
          r = wm * (r * ratio) + (1 - wm) * (r + dv); g = wm * (g * ratio) + (1 - wm) * (g + dv); b = wm * (b * ratio) + (1 - wm) * (b + dv);
          const m = Math.max(r, g, b);
          if (m > 1) { const y2 = luma(r, g, b); if (y2 < 1) { const t = (1 - y2) / (m - y2); r = y2 + (r - y2) * t; g = y2 + (g - y2) * t; b = y2 + (b - y2) * t; } }
        }
        if (vib !== 0) {
          const m = Math.max(r, g, b), mi = Math.min(r, g, b), s = m > 0 ? (m - mi) / m : 0, y2 = luma(r, g, b);
          const amt = vib * (1 - s) * (1 - s);                 // boost muted colours most, leave vivid ones
          r = y2 + (r - y2) * (1 + amt); g = y2 + (g - y2) * (1 + amt); b = y2 + (b - y2) * (1 + amt);
        }
        if (split > 0) {
          const y2 = luma(r, g, b), hi = y2 * y2, lo = (1 - y2) * (1 - y2);
          r += split * (hi * 0.6 - lo * 0.4); b += split * (lo * 0.6 - hi * 0.5); g += split * (hi * 0.15 - lo * 0.05);
        }
        F[k] = r * 255 + 0.5; F[k + 1] = g * 255 + 0.5; F[k + 2] = b * 255 + 0.5; F[k + 3] = 255;
      }
    }
    progress(id, 'finish', y1 / OH);
  }
}

/* ---------- messaging ---------- */
self.onmessage = async (e) => {
  const m = e.data, id = m.id;
  try {
    switch (m.op) {
      case 'load': {
        W = m.w; H = m.h; src = new Uint8ClampedArray(m.rgba); P = null; U = null; F = null; rawKey = '';
        post(id, { analysis: analyze() });
        break;
      }
      case 'prepare': {
        const out = prepare(m.st, id);
        post(id, { rgba: out.buffer }, [out.buffer]);
        break;
      }
      case 'alloc': {
        S = m.scale; OW = W * S; OH = H * S; fid = m.fidelity; mix = m.mix == null ? 1 : m.mix; rawKey = '';
        LW = mix < 1 && S > 1 ? { h: lanczosWeights(W, OW, S), v: lanczosWeights(H, OH, S) } : null;
        U = new Uint8ClampedArray(OW * OH * 4);
        post(id, {});
        break;
      }
      case 'tile': aiTile(m.t); post(id, {}); break;
      case 'lanczos': {
        if (S === 1) { for (let i = 0, j = 0; i < W * H; i++, j += 4) { U[j] = P[0][i] * 255 + 0.5; U[j + 1] = P[1][i] * 255 + 0.5; U[j + 2] = P[2][i] * 255 + 0.5; U[j + 3] = 255; } }
        else lanczosUp(id);
        post(id, {});
        break;
      }
      case 'setKey': rawKey = m.key; post(id, {}); break;
      case 'hasKey': post(id, { has: !!U && rawKey === m.key }); break;
      case 'finish': {
        finish(m.st, id);
        const bmp = await createImageBitmap(new ImageData(F, OW, OH));
        if (!m.keepRaw) { U = null; rawKey = ''; }
        const fb = F; F = null;
        // stats: how far the result strays from the original, measured at the original size
        let err = 0, cnt = 0; const st = Math.max(1, Math.floor(Math.sqrt(W * H / 250000)));
        for (let y = 0; y < H; y += st) for (let x = 0; x < W; x += st) {
          let r = 0, g = 0, b = 0;
          for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) { const k = ((y * S + j) * OW + x * S + i) * 4; r += fb[k]; g += fb[k + 1]; b += fb[k + 2]; }
          const q = (y * W + x) * 4, s2 = S * S;
          err += ((r / s2 - src[q]) ** 2 + (g / s2 - src[q + 1]) ** 2 + (b / s2 - src[q + 2]) ** 2) / 3; cnt++;
        }
        const psnr = 10 * Math.log10(255 * 255 / Math.max(1e-6, err / cnt));
        post(id, { bitmap: bmp, w: OW, h: OH, psnr }, [bmp]);
        break;
      }
      case 'encode': {
        const c = new OffscreenCanvas(m.bitmap.width, m.bitmap.height), x = c.getContext('2d');
        if (m.type === 'image/jpeg') { x.fillStyle = '#000'; x.fillRect(0, 0, c.width, c.height); }
        x.drawImage(m.bitmap, 0, 0); m.bitmap.close();
        const blob = await c.convertToBlob({ type: m.type, quality: m.quality });
        post(id, { blob });
        break;
      }
      default: throw new Error('Unknown op ' + m.op);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: (err && err.message) || String(err) });
  }
};
