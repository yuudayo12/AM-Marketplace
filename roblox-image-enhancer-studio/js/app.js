/* Roblox Image Enhancer Studio: UI, viewer and pipeline orchestration. */
{
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtBytes = (b) => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
  const fmtTime = (ms) => ms < 1000 ? '<1 s' : ms < 60000 ? Math.round(ms / 1000) + ' s' : Math.floor(ms / 60000) + ' min ' + Math.round(ms % 60000 / 1000) + ' s';
  const MAX_IN = 16e6;
  const isAppleTouch = /iP(ad|hone|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const MAX_OUT = isAppleTouch ? 16.7e6 : 36e6;

  /* ---------- state ---------- */
  let img = null;          // {name, type, bytes, w, h, rgba, bitmap, id}
  let analysis = null;
  let result = null;       // {bitmap, w, h, label, settings, engine, psnr, blobs:{}}
  let history = [];
  let busy = false, abort = null;

  const engine = new SREngine();

  /* ---------- controls ---------- */
  const GROUPS = {
    scale: [['1', 'Original'], ['2', '2X HD'], ['4', '4X Ultra HD']],
    detail: [['1', 'Low'], ['2', 'Medium'], ['3', 'High']],
    sharp: [['0', 'Off'], ['1', 'Low'], ['2', 'Medium'], ['3', 'High']],
    denoise: [['0', 'Off'], ['1', 'Low'], ['2', 'Medium'], ['3', 'High']],
    light: [['preserve', 'Preserve'], ['subtle', 'Subtle'], ['cinematic', 'Cinematic clarity']],
    colour: [['preserve', 'Preserve'], ['vibrance', 'Natural vibrance'], ['cinematic', 'Cinematic']],
    face: [['strict', 'Strict original face preservation'], ['restore', 'Face restoration (generative)']],
    fmt: [['png', 'PNG'], ['jpg', 'JPG']],
    engine: [['ai', 'AI super-resolution · Real-ESRGAN'], ['classic', 'Classic · Lanczos-3 + edge-aware']],
    mix: [['1', 'Full'], ['0.65', 'Balanced']],
    view: [['split', 'Split'], ['a', 'Original'], ['b', 'Enhanced']],
  };
  for (const [g, opts] of Object.entries(GROUPS)) {
    $('g-' + g).innerHTML = opts.map(([v, t]) => `<input type="radio" name="${g}" id="${g}-${v}" value="${v}"><label for="${g}-${v}">${t}</label>`).join('');
  }
  const PRESETS = [
    ['natural', 'Natural HD', 'Faithful and clean', { detail: '2', sharp: '1', denoise: '1', light: 'preserve', colour: 'preserve' }],
    ['ultra', 'Ultra Sharp', 'Crisp edges and text', { detail: '3', sharp: '3', denoise: '1', light: 'preserve', colour: 'preserve' }],
    ['cinematic', 'Cinematic', 'Depth and graded colour', { detail: '2', sharp: '2', denoise: '1', light: 'cinematic', colour: 'cinematic' }],
    ['realistic', 'Realistic Graphics', 'Texture and vibrance', { detail: '3', sharp: '2', denoise: '2', light: 'subtle', colour: 'vibrance' }],
    ['clean', 'Clean & Detailed', 'Removes JPEG noise', { detail: '2', sharp: '1', denoise: '3', light: 'preserve', colour: 'preserve' }],
    ['night', 'Night Scene', 'Shadow detail, calm neon', { detail: '2', sharp: '1', denoise: '3', light: 'subtle', colour: 'preserve' }],
  ];
  $('presets').innerHTML = PRESETS.map(([id, n, d]) => `<button type="button" class="pre" id="pre-${id}" data-p="${id}" aria-pressed="false"><b>${n}</b><span>${d}</span></button>`).join('');
  const getv = (g) => (document.querySelector(`input[name="${g}"]:checked`) || {}).value;
  const setv = (g, v) => { const e = $(`${g}-${v}`); if (e && !e.disabled) e.checked = true; };
  let preset = 'natural';
  function applyPreset(id) {
    preset = id; const p = PRESETS.find((x) => x[0] === id)[3];
    for (const k in p) setv(k, p[k]);
    markPreset(); refreshState();
  }
  function markPreset() {
    const p = PRESETS.find((x) => x[0] === preset)[3], same = Object.keys(p).every((k) => getv(k) === p[k]);
    for (const b of document.querySelectorAll('.pre')) b.setAttribute('aria-pressed', String(b.dataset.p === preset && same));
  }
  $('presets').addEventListener('click', (e) => { const b = e.target.closest('.pre'); if (b) applyPreset(b.dataset.p); });
  setv('scale', '4'); setv('fmt', 'png'); setv('face', 'strict'); setv('view', 'split'); setv('engine', 'ai'); setv('mix', '1');
  applyPreset('natural');
  $('face-restore').disabled = true;
  $('faceNote').textContent = 'Face restoration models (GFPGAN, CodeFormer) are trained on human photos and repaint blocky avatar faces as human-like ones, so they are deliberately not included. Faces get the same fidelity-locked processing as the rest of the image.';

  /* ---------- worker RPC ---------- */
  const worker = new Worker('js/worker.js');
  let seq = 0; const calls = new Map();
  worker.onmessage = (e) => {
    const m = e.data, c = calls.get(m.id); if (!c) return;
    if (m.progress) { c.onProgress && c.onProgress(m); return; }
    calls.delete(m.id); m.ok ? c.res(m) : c.rej(new Error(m.error));
  };
  worker.onerror = (e) => { for (const c of calls.values()) c.rej(new Error(e.message || 'Worker failed')); calls.clear(); };
  const rpc = (op, data = {}, transfer = [], onProgress) => new Promise((res, rej) => { const id = ++seq; calls.set(id, { res, rej, onProgress }); worker.postMessage(Object.assign({ id, op }, data), transfer); });

  /* ---------- GPU engine ---------- */
  let weightsP = null;
  if (engine.ok) {
    $('gpuChip').className = 'chip ok'; $('gpuText').textContent = 'GPU ready';
    $('gpuChip').title = engine.renderer;
    $('engineNote').textContent = 'Real-ESRGAN general x4v3 (BSD-3), 1.2M parameters, runs on your GPU via WebGL2. A fidelity lock keeps the result consistent with the original.';
  } else {
    $('gpuChip').className = 'chip warn'; $('gpuText').textContent = 'No WebGL2 GPU';
    $('engine-ai').disabled = true; setv('engine', 'classic'); $('mixRow').hidden = true;
    $('engineNote').textContent = 'AI super-resolution needs WebGL2 with float render targets (' + engine.reason + '). Classic processing is used instead.';
  }
  function loadWeights() {
    if (!weightsP) weightsP = (async () => {
      const urls = ['models/realesr-general-x4v3.f16.json', 'models/realesr-general-wdn-x4v3.f16.json'];
      const bufs = [];
      let got = 0; const total = 3235464 * 2;
      for (const u of urls) {
        const r = await fetch(u); if (!r.ok) throw new Error('Could not load model file ' + u + ' (' + r.status + ')');
        const rd = r.body.getReader(), parts = [];
        for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; say(`Loading AI model… ${fmtBytes(got)} of about ${fmtBytes(total)}`); bar(Math.min(99, got / total * 100)); }
        const m = JSON.parse(await new Blob(parts).text());
        if (m.format !== 'float16-le-base64') throw new Error('Unknown model format in ' + u);
        const bin = atob(m.data), bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        if (crypto.subtle) {
          const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
          if (h !== m.sha256) throw new Error('Model file ' + u + ' is corrupted (checksum mismatch)');
        }
        bufs.push(bytes.buffer);
      }
      engine.setWeights(bufs[0], bufs[1]);
    })().catch((e) => { weightsP = null; throw e; });
    return weightsP;
  }

  let downloads = null;
  (async () => { try { if (window.claude && window.claude.use) downloads = await window.claude.use('downloads'); } catch (e) { downloads = null; } })();

  /* ---------- pipeline steps ---------- */
  const STEPS = [['analyse', 'Analyse'], ['prep', 'Prepare'], ['upscale', 'Upscale'], ['lock', 'Fidelity lock'], ['finish', 'Detail · light · colour'], ['output', 'Output']];
  $('steps').innerHTML = STEPS.map(([k, t]) => `<span class="st" id="st-${k}"><i></i>${t}</span>`).join('');
  const step = (k, s) => { const e = $('st-' + k); if (e) e.className = 'st' + (s ? ' ' + s : ''); };
  const resetSteps = () => STEPS.forEach(([k]) => step(k, k === 'analyse' && img ? 'done' : ''));
  const say = (t, err) => { $('msg').textContent = t; $('msg').className = 'msg' + (err ? ' err' : ''); };
  const bar = (p) => { $('barFill').style.width = Math.max(0, Math.min(100, p)) + '%'; };

  /* ---------- loading images ---------- */
  async function loadFile(file, label) {
    if (busy) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type) && !/\.(png|jpe?g|webp)$/i.test(file.name || '')) { say('Unsupported file type. Use PNG, JPG or WEBP.', true); return; }
    say('Decoding image…');
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (e) { say('Could not decode this image. It may be corrupt or in an unsupported format.', true); return; }
    if (bmp.width * bmp.height > MAX_IN) { say(`Image is ${bmp.width}×${bmp.height}; the limit is ${Math.round(MAX_IN / 1e6)} megapixels.`, true); bmp.close(); return; }
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(bmp, 0, 0);
    const data = x.getImageData(0, 0, c.width, c.height).data;
    img = { name: label || file.name || 'image', type: file.type || 'image', bytes: file.size, w: bmp.width, h: bmp.height, rgba: data, bitmap: bmp, id: Date.now() + Math.random() };
    result = null; setView('split');
    $('fileName').textContent = img.name;
    step('analyse', 'run');
    const copy = data.slice().buffer;
    const r = await rpc('load', { rgba: copy, w: img.w, h: img.h }, [copy]);
    analysis = r.analysis; step('analyse', 'done');
    renderAnalysis(); refreshState(); fitView(); draw();
    say(`Loaded ${img.w}×${img.h}. Choose settings and press GENERATE.`); bar(0);
    $('empty').hidden = true;
  }
  function renderAnalysis() {
    const a = analysis, g = gcd(img.w, img.h);
    const noise = a.noise < 2 ? 'Very low' : a.noise < 4 ? 'Low' : a.noise < 7 ? 'Moderate' : 'High';
    const comp = a.blockiness > 1.35 ? 'Strong blocking' : a.blockiness > 1.12 ? 'Mild blocking' : 'None detected';
    const sharp = a.sharpness < 60 ? 'Soft' : a.sharpness < 250 ? 'Moderate' : 'Crisp';
    const light = { night: 'Night / very dark', dark: 'Low light', bright: 'Bright daylight', balanced: 'Balanced' }[a.lighting];
    const rows = [['Resolution', `${img.w} × ${img.h}`], ['Aspect ratio', `${img.w / g}:${img.h / g}` + (img.w / g > 50 ? ` (${(img.w / img.h).toFixed(2)})` : '')], ['Format', `${(img.type.split('/')[1] || '?').toUpperCase()} · ${fmtBytes(img.bytes)}`],
      ['Noise', `${noise} (σ ${a.noise.toFixed(1)})`], ['Compression', comp], ['Edge sharpness', sharp], ['Lighting', light + (a.neon > 0.004 ? ', neon' : '')]];
    $('analysis').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
    const s = PRESETS.find((p) => p[0] === a.suggest);
    $('sugg').hidden = false;
    $('sugg').innerHTML = `Suggested preset: <b>${s[1]}</b> <button type="button" class="link" id="useSugg">Apply</button>`;
    $('useSugg').onclick = () => applyPreset(s[0]);
  }
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);

  $('drop').onclick = () => $('file').click();
  $('drop').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } };
  $('file').onchange = () => { const f = $('file').files[0]; if (f) loadFile(f); $('file').value = ''; };
  let dragN = 0;
  addEventListener('dragenter', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { dragN++; $('dropall').classList.add('on'); } });
  addEventListener('dragleave', () => { if (--dragN <= 0) { dragN = 0; $('dropall').classList.remove('on'); } });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => { e.preventDefault(); dragN = 0; $('dropall').classList.remove('on'); const f = e.dataTransfer.files[0]; if (f) loadFile(f); });
  addEventListener('paste', (e) => { const f = [...(e.clipboardData || {}).files || []].find((f) => f.type.startsWith('image/')); if (f) loadFile(f, 'pasted-image.png'); });

  async function loadSample() {
    const c = drawScene('garage', 1);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.6));
    loadFile(new File([blob], 'sample-garage-scene.jpg', { type: 'image/jpeg' }), 'sample-garage-scene.jpg (generated)');
  }
  $('sampleBtn').onclick = loadSample;

  /* ---------- settings to pipeline parameters ---------- */
  function settings() {
    const ai = getv('engine') === 'ai' && engine.ok;
    const dn = +getv('denoise'), sh = +getv('sharp'), det = +getv('detail'), light = getv('light'), col = getv('colour');
    const a = analysis || { noise: 3, blockiness: 1 };
    const blocky = a.blockiness > 1.12;
    return {
      ai, scale: +getv('scale'), presetName: (PRESETS.find((p) => p[0] === preset) || [])[1],
      denoiseLevel: dn,
      denoisePre: ai ? Math.max(0, dn - 1) : dn,
      dni: [0, 0.35, 0.65, 1][dn],
      deblock: blocky ? (dn >= 2 ? 1 : dn === 1 ? 0.6 : 0) : 0,
      mix: ai ? +getv('mix') : 1,
      sharpAmt: [0, 0.35, 0.7, 1.1][sh] * (ai ? 0.25 : 1),
      sharpThreshold: 0.004 + Math.min(0.02, a.noise / 255 * (dn ? 0.4 : 0.8)),
      detailAmt: [0, 0.05, 0.11, 0.18][det] * (ai ? 0.6 : 1),
      localContrast: { preserve: 0, subtle: 0.08, cinematic: 0.18 }[light],
      shadowLift: { preserve: 0, subtle: 0.025, cinematic: 0.02 }[light],
      nightLift: preset === 'night' && light !== 'preserve' ? 0.12 : 0,
      vibrance: { preserve: 0, vibrance: 0.22, cinematic: 0.1 }[col],
      contrast: col === 'cinematic' ? 0.09 : 0,
      splitTone: col === 'cinematic' ? 0.03 : 0,
      labels: { detail: getv('detail'), sharp: getv('sharp'), denoise: getv('denoise'), light, colour: col },
    };
  }

  function refreshState() {
    markPreset();
    const ok = !!img && !busy;
    $('genBtn').disabled = !ok;
    // disable scales the browser cannot hold
    let note = '';
    for (const s of [1, 2, 4]) {
      const e = $('scale-' + s), big = img && img.w * img.h * s * s > MAX_OUT;
      e.disabled = !!big;
      if (big && e.checked) { setv('scale', s === 4 ? '2' : '1'); }
      if (big && s === 4) note = `4X would be ${img.w * 4}×${img.h * 4}, beyond what this browser can hold in memory.`;
    }
    const s = +getv('scale');
    $('scaleNote').textContent = img ? (note || `Output ${img.w * s} × ${img.h * s} · aspect ratio kept`) : 'Aspect ratio is always preserved.';
    $('scaleNote').className = 'note' + (note ? ' warn' : '');
    $('qualRow').hidden = getv('fmt') !== 'jpg';
    $('dlBtn').disabled = !result || busy;
    $('mixRow').hidden = getv('engine') !== 'ai' || !engine.ok;
    renderOut();
  }
  document.addEventListener('change', (e) => {
    if (e.target.name === 'view') { setView(getv('view')); return; }
    if (e.target.name === 'fmt' || e.target.id === 'qual') { refreshState(); scheduleSize(); return; }
    refreshState();
  });
  $('qual').addEventListener('input', () => { $('qualTxt').textContent = $('qual').value; });
  $('qualTxt').textContent = $('qual').value;

  /* ---------- generate ---------- */
  $('genBtn').onclick = generate;
  $('cancelBtn').onclick = () => abort && abort.abort();
  async function generate() {
    if (!img || busy) return;
    const st = settings(), S = st.scale, t0 = performance.now();
    busy = true; abort = new AbortController(); refreshState();
    $('cancelBtn').hidden = false; resetSteps(); bar(0);
    const key = [img.id, st.ai, S, st.denoiseLevel, st.deblock, st.mix].join('|');
    try {
      const cached = (await rpc('hasKey', { key })).has;
      if (!cached) {
        step('prep', 'run'); say('Preparing: deblocking and edge-preserving denoise…');
        const prep = await rpc('prepare', { st }, [], (m) => bar(m.p * 100));
        step('prep', 'done');
        await rpc('alloc', { scale: S, fidelity: st.ai ? 1 : 0, mix: st.mix });
        if (st.ai) {
          await loadWeights();
          engine.setDenoise(st.dni);
          step('upscale', 'run'); step('lock', 'run');
          let pending = Promise.resolve();
          await engine.run(new Uint8Array(prep.rgba), img.w, img.h, {
            signal: abort.signal,
            onTile: async (t) => { const prev = pending; pending = rpc('tile', { t }, [t.data.buffer]); await prev; },
            onProgress: (p, eta, d, n) => { bar(p * 100); say(`AI super-resolution on GPU: tile ${d} of ${n} · about ${fmtTime(eta)} left`); },
          });
          await pending;
        } else {
          step('upscale', 'run');
          say(S > 1 ? 'Lanczos-3 upscaling with anti-ringing…' : 'Keeping original resolution…');
          await rpc('lanczos', {}, [], (m) => bar(m.p * 100));
        }
        step('upscale', 'done'); step('lock', st.ai ? 'done' : '');
        await rpc('setKey', { key });
      } else { ['prep', 'upscale', 'lock'].forEach((k) => step(k, k === 'lock' && !st.ai ? '' : 'done')); }
      if (abort.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      step('finish', 'run'); say('Detail, sharpening, lighting and colour…');
      const keepRaw = img.w * img.h * S * S <= 17e6;
      const r = await rpc('finish', { st, keepRaw }, [], (m) => bar(m.p * 100));
      step('finish', 'done'); step('output', 'run');
      const label = `${r.w}×${r.h} · ${st.presetName || 'Custom'} · ${st.ai ? 'AI' : 'Classic'}`;
      result = { bitmap: r.bitmap, w: r.w, h: r.h, label, st, psnr: r.psnr, blobs: {}, time: performance.now() - t0, name: img.name, scale: S, srcBitmap: img.bitmap, srcW: img.w, srcH: img.h };
      addHistory(result);
      step('output', 'done'); bar(100);
      say(`Done in ${fmtTime(result.time)}. Drag the slider to compare.`);
      setView('split'); fitView(); draw();
      busy = false; refreshState(); scheduleSize(0);
    } catch (e) {
      busy = false;
      if (e.name === 'AbortError') { say('Cancelled. The original image is untouched.'); await rpc('setKey', { key: '' }).catch(() => {}); }
      else say('Processing failed: ' + e.message, true);
      resetSteps(); bar(0); refreshState();
    } finally { $('cancelBtn').hidden = true; abort = null; }
  }

  /* ---------- output info, encoding, download ---------- */
  function renderOut() {
    if (!result) { $('outLine').textContent = img ? 'No result yet' : ''; $('sizeLine').textContent = ''; $('outInfo').innerHTML = ''; return; }
    $('outLine').innerHTML = `<b>${result.w} × ${result.h}</b> · ${result.scale}X`;
    const rows = [['Final size', `${result.w} × ${result.h}`], ['Upscaled by', result.st.ai ? 'Real-ESRGAN x4v3 (AI, GPU)' + (result.st.mix < 1 ? ', balanced' : '') : 'Lanczos-3 (classic)'], ['Fidelity vs original', `${result.psnr.toFixed(1)} dB PSNR`], ['Processing time', fmtTime(result.time)]];
    $('outInfo').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
  }
  const outFmt = () => getv('fmt') === 'jpg' ? { type: 'image/jpeg', ext: 'jpg', q: +$('qual').value / 100 } : { type: 'image/png', ext: 'png', q: undefined };
  async function encode(r) {
    const f = outFmt(), k = f.ext + (f.q || '');
    if (!r.blobs[k]) r.blobs[k] = (async () => {
      const clone = await createImageBitmap(r.bitmap);
      try { return (await rpc('encode', { bitmap: clone, type: f.type, quality: f.q }, [clone])).blob; }
      catch (e) { // no OffscreenCanvas in workers: encode here
        const c = document.createElement('canvas'); c.width = r.w; c.height = r.h; const x = c.getContext('2d');
        if (f.type === 'image/jpeg') { x.fillStyle = '#000'; x.fillRect(0, 0, c.width, c.height); }
        x.drawImage(r.bitmap, 0, 0);
        const b = await new Promise((res) => c.toBlob(res, f.type, f.q)); if (!b) throw new Error('The browser could not encode an image this large'); return b;
      }
    })().catch((e) => { delete r.blobs[k]; throw e; });
    return r.blobs[k];
  }
  let sizeTimer = 0;
  function scheduleSize(delay = 400) {
    clearTimeout(sizeTimer);
    if (!result) return;
    const r = result;
    $('sizeLine').textContent = `${outFmt().ext.toUpperCase()} size: encoding…`;
    sizeTimer = setTimeout(async () => {
      try { const b = await encode(r); if (r === result) $('sizeLine').textContent = `${outFmt().ext.toUpperCase()} · ${fmtBytes(b.size)}`; }
      catch (e) { if (r === result) $('sizeLine').textContent = 'Could not encode: ' + e.message; }
    }, delay);
  }
  $('dlBtn').onclick = async () => {
    if (!result) return;
    const r = result, f = outFmt();
    const base = r.name.replace(/\s*\(generated\)$/, '').replace(/\.[a-z0-9]+$/i, '');
    const filename = `${base}-enhanced-${r.scale}x.${f.ext}`;
    $('dlBtn').disabled = true; say('Encoding ' + f.ext.toUpperCase() + '…');
    try {
      const blob = await encode(r);
      if (downloads) {
        try { await downloads.save({ filename, data: blob }); say(`Saved ${filename} (${fmtBytes(blob.size)}).`); }
        catch (e) { say(e && e.code === 'declined' ? 'Download cancelled.' : 'Download failed: ' + ((e && (e.message || e.code)) || e), e && e.code !== 'declined'); }
      } else {
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        say(`Downloaded ${filename} (${fmtBytes(blob.size)}).`);
      }
    } catch (e) { say('Could not prepare the download: ' + e.message, true); }
    $('dlBtn').disabled = false;
  };

  /* ---------- history ---------- */
  function addHistory(r) {
    const c = document.createElement('canvas'); c.width = 112; c.height = Math.max(1, Math.round(112 * r.h / r.w));
    c.getContext('2d').drawImage(r.bitmap, 0, 0, c.width, c.height);
    r.thumb = c.toDataURL('image/jpeg', 0.7); r.when = new Date();
    history.unshift(r);
    // keep memory bounded: a few full results
    let px = 0; history = history.filter((h, i) => { px += h.w * h.h; const keep = i < 5 && (i === 0 || px < 80e6); if (!keep && h !== result) h.bitmap.close(); return keep; });
    renderHistory();
  }
  function renderHistory() {
    if (!history.length) return;
    $('hist').innerHTML = history.map((h, i) => `<button type="button" class="hi" data-i="${i}" aria-current="${h === result}"><img alt="" src="${h.thumb}"><div><b>${esc(h.label.split(' · ')[1])}</b> · ${h.scale}X<br><small>${esc(h.name)} · ${h.when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small></div></button>`).join('');
  }
  $('hist').addEventListener('click', (e) => {
    const b = e.target.closest('.hi'); if (!b || busy) return;
    result = history[+b.dataset.i]; renderHistory(); refreshState(); scheduleSize(0); setView('split'); fitView(); draw();
    say('Showing an earlier result: ' + result.label);
  });

  /* ---------- viewer ---------- */
  const cv = $('cv'), ctx = cv.getContext('2d'), stage = $('stage');
  const V = { z: 1, x: 0, y: 0, split: 0.5, mode: 'split' };
  const space = () => result ? { w: result.w, h: result.h } : img ? { w: img.w, h: img.h } : { w: 1, h: 1 };
  const origBitmap = () => (result ? result.srcBitmap : img && img.bitmap);
  function resize() { const r = stage.getBoundingClientRect(), d = devicePixelRatio || 1; cv.width = Math.max(1, Math.round(r.width * d)); cv.height = Math.max(1, Math.round(r.height * d)); }
  function fitView() {
    resize(); const s = space(), z = Math.min(cv.width / s.w, cv.height / s.h) * 0.96;
    V.z = z; V.x = (cv.width - s.w * z) / 2; V.y = (cv.height - s.h * z) / 2; draw();
  }
  function zoomAt(z, px, py) {
    const s = space(), fitZ = Math.min(cv.width / s.w, cv.height / s.h);
    z = Math.max(Math.min(fitZ * 0.5, 0.05), Math.min(32, z));
    V.x = px - (px - V.x) * z / V.z; V.y = py - (py - V.y) * z / V.z; V.z = z; draw();
  }
  function setView(m) { V.mode = result ? m : 'a'; setv('view', V.mode === 'a' && !result ? 'split' : V.mode); draw(); }
  function draw() {
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
    const ob = origBitmap(); if (!ob) { $('zoomTxt').textContent = '—'; return; }
    const s = space(), w = s.w * V.z, h = s.h * V.z;
    ctx.imageSmoothingEnabled = V.z < 2; ctx.imageSmoothingQuality = 'high';
    const showA = V.mode !== 'b' || !result, showB = result && V.mode !== 'a';
    const sx = V.mode === 'split' && result ? V.split * cv.width : V.mode === 'b' ? -1 : cv.width + 1;
    if (showA) { ctx.save(); if (showB) { ctx.beginPath(); ctx.rect(0, 0, sx, cv.height); ctx.clip(); } ctx.drawImage(ob, V.x, V.y, w, h); ctx.restore(); }
    if (showB) { ctx.save(); ctx.beginPath(); ctx.rect(Math.max(0, sx), 0, cv.width, cv.height); ctx.clip(); ctx.drawImage(result.bitmap, V.x, V.y, w, h); ctx.restore(); }
    if (V.mode === 'split' && result) {
      const d = devicePixelRatio || 1;
      ctx.fillStyle = '#fff'; ctx.fillRect(sx - d, 0, 2 * d, cv.height);
      ctx.beginPath(); ctx.arc(sx, cv.height / 2, 16 * d, 0, 7); ctx.fillStyle = '#ff5a36'; ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2 * d; ctx.beginPath();
      ctx.moveTo(sx - 5 * d, cv.height / 2 - 5 * d); ctx.lineTo(sx - 9 * d, cv.height / 2); ctx.lineTo(sx - 5 * d, cv.height / 2 + 5 * d);
      ctx.moveTo(sx + 5 * d, cv.height / 2 - 5 * d); ctx.lineTo(sx + 9 * d, cv.height / 2); ctx.lineTo(sx + 5 * d, cv.height / 2 + 5 * d); ctx.stroke();
    }
    $('tagA').hidden = !(showA && (V.mode !== 'split' || !result || sx > 80));
    $('tagB').hidden = !(showB && (V.mode !== 'split' || sx < cv.width - 80));
    $('zoomTxt').textContent = Math.round(V.z * 100) + '%';
  }
  const ptrs = new Map(); let gesture = null;
  const pos = (e) => { const r = cv.getBoundingClientRect(), d = devicePixelRatio || 1; return [(e.clientX - r.left) * d, (e.clientY - r.top) * d]; };
  stage.addEventListener('pointerdown', (e) => {
    if (!origBitmap()) { $('file').click(); return; }
    stage.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, pos(e));
    const [px] = pos(e), d = devicePixelRatio || 1;
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; gesture = { pinch: Math.hypot(a[0] - b[0], a[1] - b[1]), z: V.z }; }
    else if (V.mode === 'split' && result && Math.abs(px - V.split * cv.width) < 22 * d) gesture = { slider: true };
    else { gesture = { pan: true }; stage.classList.add('drag'); }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) { if (result && V.mode === 'split') { const [px] = pos(e); stage.style.cursor = Math.abs(px - V.split * cv.width) < 22 * (devicePixelRatio || 1) ? 'ew-resize' : ''; } return; }
    const prev = ptrs.get(e.pointerId), p = pos(e); ptrs.set(e.pointerId, p);
    if (!gesture) return;
    if (gesture.pinch && ptrs.size === 2) { const [a, b] = [...ptrs.values()]; const dd = Math.hypot(a[0] - b[0], a[1] - b[1]); zoomAt(gesture.z * dd / gesture.pinch, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2); }
    else if (gesture.slider) { V.split = Math.max(0, Math.min(1, p[0] / cv.width)); draw(); }
    else if (gesture.pan) { V.x += p[0] - prev[0]; V.y += p[1] - prev[1]; draw(); }
  });
  const up = (e) => { ptrs.delete(e.pointerId); if (!ptrs.size) { gesture = null; stage.classList.remove('drag'); } };
  stage.addEventListener('pointerup', up); stage.addEventListener('pointercancel', up);
  stage.addEventListener('wheel', (e) => { if (!origBitmap()) return; e.preventDefault(); const [px, py] = pos(e); zoomAt(V.z * Math.pow(1.0015, -e.deltaY), px, py); }, { passive: false });
  stage.addEventListener('dblclick', (e) => { const [px, py] = pos(e); if (V.z < 0.99) zoomAt(1, px, py); else fitView(); });
  const center = () => [cv.width / 2, cv.height / 2];
  $('zIn').onclick = () => zoomAt(V.z * 1.5, ...center());
  $('zOut').onclick = () => zoomAt(V.z / 1.5, ...center());
  $('zFit').onclick = fitView;
  $('z100').onclick = () => zoomAt(1, ...center());
  $('zReset').onclick = () => { V.split = 0.5; setView(result ? 'split' : 'a'); fitView(); };
  $('zFull').onclick = async () => {
    const v = $('viewer');
    if (document.fullscreenElement) { document.exitFullscreen(); return; }
    if (v.classList.contains('expanded')) { v.classList.remove('expanded'); requestAnimationFrame(fitView); return; }
    try { await v.requestFullscreen(); } catch (e) { v.classList.add('expanded'); }
    requestAnimationFrame(fitView);
  };
  document.addEventListener('fullscreenchange', () => requestAnimationFrame(fitView));
  addEventListener('keydown', (e) => {
    if (e.target.closest('input,textarea,select') && e.target.type !== 'radio') return;
    const c = center();
    if (e.key === '+' || e.key === '=') zoomAt(V.z * 1.5, ...c);
    else if (e.key === '-') zoomAt(V.z / 1.5, ...c);
    else if (e.key === '0') fitView();
    else if (e.key === '1') zoomAt(1, ...c);
    else if (e.key === 'f' || e.key === 'F') $('zFull').click();
    else if (e.key === 'Escape' && $('viewer').classList.contains('expanded')) { $('viewer').classList.remove('expanded'); requestAnimationFrame(fitView); }
  });
  const ro = new ResizeObserver(() => { const s = space(), old = cv.width; resize(); if (old <= 1 || !origBitmap()) return; fitView(); });
  ro.observe(stage);
  refreshState(); resetSteps();

  // open mid-use with the generated sample scene
  loadSample();

  // test hooks (used by tools/run_tests.cjs)
  self.__studio = { loadFile, generate, settings, applyPreset, setv, get result() { return result; }, get analysis() { return analysis; }, get busy() { return busy; }, encode: () => encode(result), engine };
}
