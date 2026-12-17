/* End-to-end quality test in headless Chromium.
 * For each scene: render ground truth at 1280x720, make a degraded "screenshot"
 * (area-downscaled by 4 to 320x180, or by the given factor; JPEG q70), enhance back to 1280x720, and compare
 * against the ground truth and a plain bicubic upscale.
 * Usage: (serve this folder on :8765) node tools/run_tests.cjs <outdir> [scene,...] [ai|classic] [mix 1|0.65] [factor 4|2]
 */
const { chromium } = require('playwright');
const fs = require('fs');
(async () => {
  const out = process.argv[2] || 'test-out', only = process.argv[3], eng = process.argv[4] || 'ai', mix = process.argv[5] || '1', fac = +(process.argv[6] || 4), tag = eng + (mix !== '1' ? '-balanced' : '') + (fac !== 4 ? '-x' + fac : '');
  fs.mkdirSync(out, { recursive: true });
  const b = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'] });
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  p.on('pageerror', (e) => console.log('PAGEERR', e.message));
  await p.goto('http://localhost:8765/index.html');
  await p.waitForFunction(() => window.__studio && __studio.analysis, null, { timeout: 60000 });
  const scenes = only ? only.split(',') : await p.evaluate(() => SCENE_NAMES);
  const rows = [];
  for (const sc of scenes) {
    const t0 = Date.now();
    const r = await p.evaluate(async ([sc, eng, mix, fac]) => {
      const gt = drawScene(sc, 2), lo = document.createElement('canvas'); lo.width = 1280 / fac; lo.height = 720 / fac;
      const lx = lo.getContext('2d'); lx.imageSmoothingQuality = 'high';
      // area downscale by 4 (2 halvings) to mimic a low-res capture
      const mid = document.createElement('canvas'); mid.width = 640; mid.height = 360; const mx = mid.getContext('2d'); mx.imageSmoothingQuality = 'high'; mx.drawImage(gt, 0, 0, 640, 360);
      lx.drawImage(mid, 0, 0, lo.width, lo.height);
      const blob = await new Promise((res) => lo.toBlob(res, 'image/jpeg', 0.7));
      await __studio.loadFile(new File([blob], sc + '.jpg', { type: 'image/jpeg' }));
      __studio.applyPreset(__studio.analysis.suggest); __studio.setv('scale', String(fac)); __studio.setv('engine', eng); __studio.setv('mix', mix);
      const used = __studio.analysis.suggest;
      await __studio.generate();
      const res = __studio.result; if (!res) return { err: document.getElementById('msg').textContent };
      const W = 1280, H = 720, c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d');
      const px = (src) => { x.clearRect(0, 0, W, H); x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, W, H); return x.getImageData(0, 0, W, H).data; };
      const G = px(gt), E = px(res.bitmap);
      const inBmp = await createImageBitmap(blob), Bc = px(inBmp);
      const psnr = (A) => { let s = 0; for (let i = 0; i < A.length; i += 4) for (let k = 0; k < 3; k++) s += (A[i + k] - G[i + k]) ** 2; return 10 * Math.log10(255 * 255 / (s / (A.length / 4 * 3))); };
      // gradient-magnitude similarity (edges/detail) vs ground truth
      const grad = (A) => { const g = new Float32Array(W * H); for (let y = 1; y < H - 1; y++) for (let xx = 1; xx < W - 1; xx++) { const i = (y * W + xx) * 4, l = (j) => A[j] * .2126 + A[j + 1] * .7152 + A[j + 2] * .0722; g[y * W + xx] = Math.hypot(l(i + 4) - l(i - 4), l(i + 4 * W) - l(i - 4 * W)); } return g; };
      const gG = grad(G), gms = (A) => { const g = grad(A); let s = 0; for (let i = 0; i < g.length; i++) s += (2 * g[i] * gG[i] + 170) / (g[i] ** 2 + gG[i] ** 2 + 170); return s / g.length; };
      // side-by-side crops for visual inspection: bicubic | enhanced | ground truth
      const cw = 420, ch = 300, cx0 = { closeup: 430, crowd: 0, ui: 0, neon: 420, car: 430, night: 380, garage: 480, day: 340 }[sc] || 400, cy0 = sc === 'ui' ? 0 : sc === 'closeup' ? 40 : 380;
      const sheet = document.createElement('canvas'); sheet.width = cw * 3 + 20; sheet.height = ch; const sx = sheet.getContext('2d');
      sx.imageSmoothingQuality = 'high';
      sx.drawImage(inBmp, cx0 / fac, cy0 / fac, cw / fac, ch / fac, 0, 0, cw, ch);
      sx.drawImage(res.bitmap, cx0 * res.w / W, cy0 * res.h / H, cw * res.w / W, ch * res.h / H, cw + 10, 0, cw, ch);
      sx.drawImage(gt, cx0, cy0, cw, ch, 2 * cw + 20, 0, cw, ch);
      return { preset: used, label: res.label, fidelity: res.psnr, psnrBicubic: psnr(Bc), psnrEnh: psnr(E), gmsBicubic: gms(Bc), gmsEnh: gms(E), sheet: sheet.toDataURL('image/png') };
    }, [sc, eng, mix, fac]);
    if (r.err) { console.log(sc, 'ERROR', r.err); continue; }
    fs.writeFileSync(`${out}/${sc}-${tag}.png`, Buffer.from(r.sheet.split(',')[1], 'base64'));
    delete r.sheet; r.scene = sc; r.seconds = (Date.now() - t0) / 1000; rows.push(r);
    console.log(JSON.stringify(r));
  }
  fs.writeFileSync(`${out}/results-${tag}.json`, JSON.stringify(rows, null, 1));
  await b.close();
})();
