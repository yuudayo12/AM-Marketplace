/* Procedural blocky-game test scenes (original artwork, drawn in code).
 * drawScene(name, k) returns a canvas of 640k x 360k. Scenes: day, garage, night,
 * closeup, crowd, car, neon, ui. Used for the built-in sample and the test suite. */
(function () {
  'use strict';
  const rr = (x, a, b, c, d, e) => { x.beginPath(); x.roundRect(a, b, c, d, e); };
  function lin(x, x0, y0, x1, y1, stops) { const g = x.createLinearGradient(x0, y0, x1, y1); stops.forEach((c, i) => g.addColorStop(i / (stops.length - 1), c)); return g; }

  function avatar(x, cx, by, s, o) {
    o = Object.assign({ skin: '#f2c230', shirt: '#2f6fd6', pants: '#2b2f3a', hat: null, hair: null, face: 'smile', light: 1 }, o);
    const sh = (c, f) => shade(c, f * o.light);
    // legs
    x.fillStyle = sh(o.pants, 0.9); x.fillRect(cx - s * 0.5, by - s * 1.0, s * 0.48, s * 1.0); x.fillStyle = sh(o.pants, 0.75); x.fillRect(cx + s * 0.02, by - s * 1.0, s * 0.48, s * 1.0);
    // torso + arms
    x.fillStyle = sh(o.shirt, 1); x.fillRect(cx - s * 0.5, by - s * 2.0, s, s);
    x.fillStyle = sh(o.shirt, 0.8); x.fillRect(cx - s * 1.0, by - s * 2.0, s * 0.48, s);
    x.fillStyle = sh(o.skin, 0.85); x.fillRect(cx + s * 0.52, by - s * 2.0, s * 0.48, s);
    x.fillStyle = sh(o.skin, 0.7); x.fillRect(cx - s * 1.0, by - s * 1.1, s * 0.48, s * 0.12);
    // head
    x.fillStyle = sh(o.skin, 1); rr(x, cx - s * 0.36, by - s * 2.72, s * 0.72, s * 0.7, s * 0.16); x.fill();
    x.fillStyle = 'rgba(0,0,0,.18)'; x.fillRect(cx + s * 0.18, by - s * 2.7, s * 0.16, s * 0.66);
    // face decal
    x.fillStyle = '#111'; x.strokeStyle = '#111'; x.lineWidth = s * 0.05;
    x.beginPath(); x.ellipse(cx - s * 0.13, by - s * 2.45, s * 0.045, s * 0.08, 0, 0, 7); x.ellipse(cx + s * 0.13, by - s * 2.45, s * 0.045, s * 0.08, 0, 0, 7); x.fill();
    x.beginPath(); if (o.face === 'smile') x.arc(cx, by - s * 2.36, s * 0.17, 0.2 * Math.PI, 0.8 * Math.PI); else { x.moveTo(cx - s * 0.12, by - s * 2.22); x.lineTo(cx + s * 0.12, by - s * 2.24); } x.stroke();
    if (o.hair) { x.fillStyle = sh(o.hair, 1); rr(x, cx - s * 0.42, by - s * 2.86, s * 0.84, s * 0.26, s * 0.1); x.fill(); x.fillRect(cx - s * 0.42, by - s * 2.7, s * 0.12, s * 0.4); }
    if (o.hat) { x.fillStyle = sh(o.hat, 1); rr(x, cx - s * 0.4, by - s * 2.95, s * 0.8, s * 0.3, [s * 0.2, s * 0.2, 0, 0]); x.fill(); x.fillStyle = sh(o.hat, 0.75); x.fillRect(cx - s * 0.05, by - s * 2.7, s * 0.6, s * 0.08); }
  }
  function shade(hex, f) {
    const n = parseInt(hex.slice(1), 16), c = (v) => Math.max(0, Math.min(255, Math.round(v * f)));
    return `rgb(${c(n >> 16)},${c((n >> 8) & 255)},${c(n & 255)})`;
  }
  function car(x, cx, by, w, o) {
    o = Object.assign({ body: '#e8e8ea', light: 1, lamps: false }, o);
    const h = w * 0.28, s = (f) => shade(o.body, f * o.light);
    x.fillStyle = 'rgba(0,0,0,.35)'; x.beginPath(); x.ellipse(cx, by, w * 0.55, w * 0.04, 0, 0, 7); x.fill();
    // body
    x.fillStyle = s(1); x.beginPath();
    x.moveTo(cx - w * 0.5, by - h * 0.25); x.lineTo(cx - w * 0.5, by - h * 0.62); x.lineTo(cx - w * 0.2, by - h * 0.7);
    x.lineTo(cx - w * 0.08, by - h * 1.05); x.lineTo(cx + w * 0.2, by - h * 1.05); x.lineTo(cx + w * 0.32, by - h * 0.72);
    x.lineTo(cx + w * 0.5, by - h * 0.62); x.lineTo(cx + w * 0.52, by - h * 0.25); x.closePath(); x.fill();
    x.fillStyle = s(0.78); x.fillRect(cx - w * 0.5, by - h * 0.45, w * 1.02, h * 0.2);
    // windows
    x.fillStyle = lin(x, 0, by - h, 0, by - h * 0.7, ['#3b4756', '#11161c']); x.beginPath();
    x.moveTo(cx - w * 0.06, by - h * 0.98); x.lineTo(cx + w * 0.18, by - h * 0.98); x.lineTo(cx + w * 0.27, by - h * 0.72); x.lineTo(cx - w * 0.17, by - h * 0.72); x.closePath(); x.fill();
    x.fillStyle = s(1); x.fillRect(cx + w * 0.05, by - h * 1.0, w * 0.02, h * 0.3);
    // spoiler
    x.fillStyle = s(0.6); x.fillRect(cx - w * 0.52, by - h * 0.86, w * 0.14, h * 0.06); x.fillRect(cx - w * 0.46, by - h * 0.8, w * 0.02, h * 0.18);
    // lamps
    x.fillStyle = o.lamps ? '#fffbe0' : '#d9e3ea'; x.fillRect(cx + w * 0.44, by - h * 0.6, w * 0.07, h * 0.08);
    x.fillStyle = '#d0202a'; x.fillRect(cx - w * 0.5, by - h * 0.6, w * 0.04, h * 0.1);
    if (o.lamps) { x.fillStyle = 'rgba(255,245,200,.18)'; x.beginPath(); x.moveTo(cx + w * 0.5, by - h * 0.58); x.lineTo(cx + w * 1.1, by - h * 0.9); x.lineTo(cx + w * 1.1, by + h * 0.1); x.closePath(); x.fill(); }
    // stripe + number
    x.fillStyle = '#c3172b'; x.fillRect(cx - w * 0.45, by - h * 0.56, w * 0.9, h * 0.05);
    x.fillStyle = '#111'; x.font = `700 ${h * 0.22}px Arial`; x.fillText('86', cx - w * 0.06, by - h * 0.28);
    // wheels
    for (const wx of [cx - w * 0.3, cx + w * 0.3]) {
      x.fillStyle = '#121212'; x.beginPath(); x.arc(wx, by - h * 0.18, h * 0.3, 0, 7); x.fill();
      x.fillStyle = '#9aa0a8'; x.beginPath(); x.arc(wx, by - h * 0.18, h * 0.17, 0, 7); x.fill();
      x.strokeStyle = '#555'; x.lineWidth = h * 0.03; for (let i = 0; i < 5; i++) { const a = i * 1.2566; x.beginPath(); x.moveTo(wx, by - h * 0.18); x.lineTo(wx + Math.cos(a) * h * 0.16, by - h * 0.18 + Math.sin(a) * h * 0.16); x.stroke(); }
    }
  }
  function building(x, bx, by, w, h, c, lit, light) {
    x.fillStyle = shade(c, light); x.fillRect(bx, by - h, w, h);
    x.fillStyle = shade(c, light * 0.7); x.fillRect(bx + w, by - h + 6, 10, h - 6);
    for (let yy = by - h + 10; yy < by - 14; yy += 18) for (let xx = bx + 8; xx < bx + w - 10; xx += 16) {
      x.fillStyle = lit && ((xx * 7 + yy * 3) % 5 > 1) ? '#ffd98a' : shade('#20303e', light); x.fillRect(xx, yy, 9, 10);
    }
  }
  function neonText(x, t, px, py, size, col) {
    x.font = `800 ${size}px "Arial Black",Arial`; x.shadowColor = col; x.shadowBlur = size * 0.6; x.fillStyle = col; x.fillText(t, px, py);
    x.shadowBlur = 0; x.fillStyle = '#ffffff'; x.globalAlpha = 0.7; x.fillText(t, px, py); x.globalAlpha = 1;
  }
  function floor(x, y0, c1, c2, light) {
    x.fillStyle = lin(x, 0, y0, 0, 360, [shade(c1, light), shade(c2, light)]); x.fillRect(0, y0, 640, 360 - y0);
    x.strokeStyle = 'rgba(0,0,0,.18)'; x.lineWidth = 1;
    for (let i = -20; i <= 20; i++) { x.beginPath(); x.moveTo(320 + i * 14, y0); x.lineTo(320 + i * 70, 360); x.stroke(); }
    for (let yy = y0; yy < 360; yy += (yy - y0) * 0.25 + 4) { x.beginPath(); x.moveTo(0, yy); x.lineTo(640, yy); x.stroke(); }
  }
  function ui(x) {
    x.fillStyle = 'rgba(0,0,0,.45)'; rr(x, 8, 8, 230, 74, 6); x.fill();
    x.font = '600 11px Arial'; const lines = [['Kai_Builds', ': this map looks so clean'], ['NeoDrift77', ': race at the docks?'], ['[System]', ' Server restarts in 5 min']];
    lines.forEach(([a, b], i) => { x.fillStyle = i === 2 ? '#ffcf4a' : '#6fc3ff'; x.fillText(a, 16, 28 + i * 20); x.fillStyle = '#fff'; x.fillText(b, 16 + x.measureText(a).width, 28 + i * 20); });
    x.fillStyle = 'rgba(0,0,0,.45)'; rr(x, 500, 8, 132, 96, 6); x.fill();
    x.fillStyle = '#fff'; x.font = '700 11px Arial'; x.fillText('Players     Cash', 510, 26);
    x.font = '11px Arial'; [['Kai_Builds', '$12,400'], ['NeoDrift77', '$9,050'], ['Luma_RBX', '$4,875'], ['You', '$2,310']].forEach(([a, b], i) => { x.fillText(a, 510, 46 + i * 16); x.fillText(b, 586, 46 + i * 16); });
    for (let i = 0; i < 6; i++) { x.fillStyle = 'rgba(20,20,24,.7)'; rr(x, 197 + i * 42, 318, 38, 34, 5); x.fill(); x.fillStyle = '#fff'; x.font = '700 10px Arial'; x.fillText(String(i + 1), 201 + i * 42, 330); }
  }

  const SCENES = {
    day(x) {
      x.fillStyle = lin(x, 0, 0, 0, 220, ['#5aa7ff', '#cfe8ff']); x.fillRect(0, 0, 640, 220);
      building(x, 30, 220, 90, 150, '#c9c3b5', false, 1); building(x, 150, 220, 70, 110, '#8fa3b8', false, 1); building(x, 470, 220, 120, 170, '#d7d2c6', false, 1);
      floor(x, 220, '#6d6f73', '#4a4c50', 1);
      x.fillStyle = '#f5f5f5'; for (let i = 0; i < 6; i++) x.fillRect(40 + i * 110, 300, 60, 6);
      car(x, 330, 300, 260, { body: '#f2f2f4' });
      avatar(x, 120, 318, 36, { shirt: '#d93b3b', hat: '#1f1f1f' }); avatar(x, 545, 312, 34, { skin: '#f4d28c', shirt: '#2e9e5b', hair: '#5a3a22' });
      x.fillStyle = '#273544'; x.fillRect(250, 40, 150, 36); x.fillStyle = '#fff'; x.font = '800 20px Arial'; x.fillText('TUNER CITY', 262, 66);
    },
    garage(x) {
      x.fillStyle = '#16181c'; x.fillRect(0, 0, 640, 360);
      x.fillStyle = '#23262b'; x.fillRect(0, 0, 640, 200);
      for (let i = 0; i < 3; i++) { const lx = 120 + i * 200; x.fillStyle = '#f4f1e6'; x.fillRect(lx - 40, 24, 80, 6); const g = x.createRadialGradient(lx, 40, 4, lx, 160, 220); g.addColorStop(0, 'rgba(255,248,225,.35)'); g.addColorStop(1, 'rgba(255,248,225,0)'); x.fillStyle = g; x.fillRect(0, 0, 640, 360); }
      x.fillStyle = '#3a3d44'; for (let i = 0; i < 8; i++) x.fillRect(i * 84, 100, 76, 100);
      x.fillStyle = '#ffcf33'; x.fillRect(20, 120, 40, 60); x.fillStyle = '#b3242e'; x.fillRect(560, 130, 60, 70);
      floor(x, 200, '#3b3e44', '#1b1d21', 0.9);
      car(x, 320, 305, 300, { body: '#1e5fd0', light: 0.85 });
      avatar(x, 560, 318, 32, { shirt: '#111111', hair: '#e8e8e8', light: 0.8 });
      x.fillStyle = '#e0e0e0'; x.font = '700 14px Arial'; x.fillText('BAY 03', 290, 90);
    },
    night(x) {
      x.fillStyle = lin(x, 0, 0, 0, 230, ['#050914', '#1a2440']); x.fillRect(0, 0, 640, 230);
      x.fillStyle = '#fff'; for (let i = 0; i < 70; i++) x.fillRect((i * 97) % 640, (i * 53) % 150, 1.2, 1.2);
      x.fillStyle = '#e8ecf2'; x.beginPath(); x.arc(560, 50, 18, 0, 7); x.fill();
      building(x, 20, 230, 100, 160, '#2a2f3c', true, 0.6); building(x, 140, 230, 80, 120, '#262a35', true, 0.6); building(x, 460, 230, 140, 180, '#2c3140', true, 0.6);
      floor(x, 230, '#22252c', '#0c0d10', 0.8);
      for (const lx of [90, 330, 570]) { x.fillStyle = '#444'; x.fillRect(lx, 130, 5, 160); const g = x.createRadialGradient(lx, 135, 2, lx, 135, 120); g.addColorStop(0, 'rgba(255,214,140,.5)'); g.addColorStop(1, 'rgba(255,214,140,0)'); x.fillStyle = g; x.fillRect(lx - 120, 15, 240, 240); }
      car(x, 300, 310, 250, { body: '#d9d9de', light: 0.55, lamps: true });
      avatar(x, 120, 318, 30, { shirt: '#6b3fd1', light: 0.6, hat: '#202020' });
    },
    closeup(x) {
      x.fillStyle = lin(x, 0, 0, 640, 360, ['#7cc0ff', '#d6efff']); x.fillRect(0, 0, 640, 360);
      x.fillStyle = '#5f9e4a'; x.fillRect(0, 300, 640, 60);
      avatar(x, 320, 470, 150, { shirt: '#e05a2b', hair: '#2d1b10', face: 'smile' });
      x.fillStyle = '#ffd400'; x.beginPath(); x.arc(470, 210, 22, 0, 7); x.fill(); x.fillStyle = '#111'; x.font = '700 20px Arial'; x.fillText('R$', 455, 217);
    },
    crowd(x) {
      x.fillStyle = lin(x, 0, 0, 0, 200, ['#8fc6ff', '#e9f5ff']); x.fillRect(0, 0, 640, 200);
      floor(x, 200, '#77a35a', '#4a6e35', 1);
      const cols = ['#d93b3b', '#2f6fd6', '#2e9e5b', '#f08a24', '#8b3fd1', '#1f1f1f', '#e0e0e0'];
      for (let i = 0; i < 7; i++) avatar(x, 60 + i * 86, 300 + (i % 2) * 22, 30 + (i % 3) * 3, { shirt: cols[i], skin: i % 3 ? '#f2c230' : '#e8b98a', hat: i % 2 ? '#222' : null, hair: i % 2 ? null : '#6b4423', face: i % 4 ? 'smile' : 'flat' });
    },
    car(x) {
      x.fillStyle = lin(x, 0, 0, 0, 220, ['#f9b46b', '#ffe4c4']); x.fillRect(0, 0, 640, 220);
      x.fillStyle = '#8b6a5a'; x.beginPath(); x.moveTo(0, 220); x.lineTo(120, 150); x.lineTo(260, 220); x.lineTo(400, 140); x.lineTo(640, 220); x.fill();
      floor(x, 220, '#55575c', '#2c2d31', 1);
      car(x, 320, 320, 420, { body: '#f4f4f6' });
    },
    neon(x) {
      x.fillStyle = '#07070c'; x.fillRect(0, 0, 640, 360);
      building(x, 0, 240, 200, 240, '#15151f', true, 0.5); building(x, 430, 240, 210, 240, '#16141e', true, 0.5);
      neonText(x, 'NIGHT MARKET', 210, 80, 34, '#ff2fb4'); neonText(x, 'OPEN 24H', 260, 130, 26, '#2ff2ff');
      floor(x, 240, '#1a1720', '#07070a', 1);
      x.fillStyle = 'rgba(255,47,180,.25)'; x.fillRect(200, 250, 260, 8);
      car(x, 330, 320, 240, { body: '#e9e9ef', light: 0.6, lamps: true });
      avatar(x, 540, 322, 30, { shirt: '#2ff2ff', light: 0.6, hair: '#ff2fb4' });
    },
    ui(x) { SCENES.day(x); ui(x); },
  };

  function drawScene(name, k = 1) {
    const c = document.createElement('canvas'); c.width = 640 * k; c.height = 360 * k;
    const x = c.getContext('2d'); x.scale(k, k); (SCENES[name] || SCENES.garage)(x);
    return c;
  }
  self.drawScene = drawScene; self.SCENE_NAMES = Object.keys(SCENES);
})();
