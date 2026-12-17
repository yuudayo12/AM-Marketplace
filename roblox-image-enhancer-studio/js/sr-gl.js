/* Real-ESRGAN general x4v3 (SRVGGNetCompact) inference on WebGL2.
 *
 * Network: conv3x3 3->64 + PReLU, 32 x (conv3x3 64->64 + PReLU), conv3x3 64->48,
 * pixel shuffle x4, plus nearest-upsampled input. Weights: models/*.f16.json (base64 fp16)
 * (see tools/export_weights.py). Feature maps live in RGBA16F texture arrays
 * (16 layers x 4 channels = 64). Each draw computes 4 output channels; its 3x3x64
 * weights sit in a uniform-buffer range (mat4 per input quad per tap).
 * The image is processed in overlapping tiles so memory stays bounded.
 */
(function () {
  'use strict';
  const NF = 64, NL = 34, CORE = 256, PAD = 16, TS = CORE + 2 * PAD;
  const BLOCK_FLOATS = 8 + 144 * 16; // bias, alpha, 144 mat4

  function f16ToF32(u16) {
    const out = new Float32Array(u16.length);
    for (let i = 0; i < u16.length; i++) {
      const h = u16[i], s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
      out[i] = e === 0 ? s * m * 5.960464477539063e-8
        : e === 31 ? (m ? NaN : s * Infinity)
        : s * Math.pow(2, e - 15) * (1 + m / 1024);
    }
    return out;
  }

  // layer shapes and offsets inside the flat weight file
  const LAYERS = (() => {
    const out = []; let off = 0;
    for (let l = 0; l < NL; l++) {
      const nin = l === 0 ? 3 : NF, nout = l === NL - 1 ? 48 : NF, act = l < NL - 1;
      const w = off; off += nout * nin * 9;
      const b = off; off += nout;
      let a = -1; if (act) { a = off; off += NF; }
      out.push({ nin, nout, act, w, b, a, inQ: Math.ceil(nin / 4), outQ: nout / 4 });
    }
    out.total = off;
    return out;
  })();

  const VS = `#version 300 es
void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(p*2.0-1.0,0.0,1.0);}`;

  const convFS = (first) => `#version 300 es
precision highp float;precision highp int;precision highp sampler2DArray;
uniform ${first ? 'sampler2D' : 'sampler2DArray'} src;
uniform ivec2 sz;uniform int act;
layout(std140) uniform W{vec4 bias;vec4 alpha;mat4 w[144];};
out vec4 o;
void main(){
 ivec2 p=ivec2(gl_FragCoord.xy);vec4 acc=bias;
 for(int ky=0;ky<3;ky++){int y=p.y+ky-1;if(y<0||y>=sz.y)continue;
  for(int kx=0;kx<3;kx++){int x=p.x+kx-1;if(x<0||x>=sz.x)continue;int t=ky*3+kx;
   ${first ? 'acc+=w[t]*vec4(texelFetch(src,ivec2(x,y),0).rgb,0.0);'
    : 'for(int c=0;c<16;c++)acc+=w[c*9+t]*texelFetch(src,ivec3(x,y,c),0);'}
 }}
 if(act==1)acc=max(acc,0.0)+alpha*min(acc,0.0);
 o=acc;}`;

  const SHUF = `#version 300 es
precision highp float;precision highp int;precision highp sampler2DArray;
uniform sampler2DArray f;uniform sampler2D inp;out vec4 o;
void main(){ivec2 P=ivec2(gl_FragCoord.xy);ivec2 p=P/4;int i=P.y-p.y*4,j=P.x-p.x*4;vec3 r;
 for(int c=0;c<3;c++){int k=c*16+i*4+j;r[c]=texelFetch(f,ivec3(p,k/4),0)[k-(k/4)*4];}
 r+=texelFetch(inp,p,0).rgb;o=vec4(clamp(r,0.0,1.0),1.0);}`;

  class SREngine {
    constructor() {
      this.ok = false; this.reason = ''; this.lost = false;
      try { this._init(); this.ok = true; } catch (e) { this.reason = e.message || String(e); }
    }

    _init() {
      const cv = document.createElement('canvas'); cv.width = cv.height = 1;
      const gl = cv.getContext('webgl2', { antialias: false, depth: false, stencil: false, premultipliedAlpha: false, powerPreference: 'high-performance' });
      if (!gl) throw new Error('WebGL2 is not available in this browser');
      this.gl = gl; this.canvas = cv;
      cv.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
      let fmt = null;
      if (gl.getExtension('EXT_color_buffer_float')) fmt = { i: gl.RGBA16F, t: gl.HALF_FLOAT, name: 'fp16' };
      else if (gl.getExtension('EXT_color_buffer_half_float')) fmt = { i: gl.RGBA16F, t: gl.HALF_FLOAT, name: 'fp16' };
      if (!fmt) throw new Error('GPU cannot render to float textures');
      this.fmt = fmt;
      if (gl.getParameter(gl.MAX_UNIFORM_BLOCK_SIZE) < BLOCK_FLOATS * 4) throw new Error('GPU uniform blocks too small');
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      this.renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      this.align = gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT);
      this.stride = Math.ceil(BLOCK_FLOATS * 4 / this.align) * this.align;
      this.pFirst = this._prog(convFS(true));
      this.pConv = this._prog(convFS(false));
      this.pShuf = this._prog(SHUF);
      this.vao = gl.createVertexArray();
      // textures
      this.tIn = this._tex2d(TS, TS, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
      this.tOut = this._tex2d(TS * 4, TS * 4, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
      this.fOut = this._fbo2d(this.tOut);
      this.arr = [0, 1].map(() => {
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
        gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, fmt.i, TS, TS, 16);
        this._nearest(gl.TEXTURE_2D_ARRAY);
        const fbos = [];
        for (let q = 0; q < 16; q++) {
          const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f);
          gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t, 0, q);
          if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Float framebuffer incomplete');
          fbos.push(f);
        }
        return { t, fbos };
      });
      this.ubo = gl.createBuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    _prog(fs) {
      const gl = this.gl, p = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, fs]]) {
        const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shader: ' + gl.getShaderInfoLog(s));
        gl.attachShader(p, s);
      }
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Link: ' + gl.getProgramInfoLog(p));
      const bi = gl.getUniformBlockIndex(p, 'W');
      if (bi !== gl.INVALID_INDEX) gl.uniformBlockBinding(p, bi, 0);
      p.u = (n) => gl.getUniformLocation(p, n);
      return p;
    }
    _nearest(target) {
      const gl = this.gl;
      gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    _tex2d(w, h, ifmt, f, t) {
      const gl = this.gl, tx = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tx); gl.texStorage2D(gl.TEXTURE_2D, 1, ifmt, w, h); this._nearest(gl.TEXTURE_2D);
      return tx;
    }
    _fbo2d(t) {
      const gl = this.gl, f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      return f;
    }

    /** Give both checkpoints as ArrayBuffers of fp16. */
    setWeights(x4v3, wdn) {
      this.wA = f16ToF32(new Uint16Array(x4v3));
      this.wB = f16ToF32(new Uint16Array(wdn));
      if (this.wA.length !== LAYERS.total || this.wB.length !== LAYERS.total) throw new Error('Model file has the wrong size');
      this.dn = null;
    }

    /** Denoise strength 0..1 blends the two checkpoints (Real-ESRGAN "DNI"): 1 = x4v3, 0 = wdn-x4v3. */
    setDenoise(dn) {
      if (this.dn === dn) return;
      const n = LAYERS.total, w = new Float32Array(n), a = this.wA, b = this.wB;
      for (let i = 0; i < n; i++) w[i] = dn * a[i] + (1 - dn) * b[i];
      let blocks = 0; for (const L of LAYERS) blocks += L.outQ;
      const sf = this.stride / 4, buf = new Float32Array(blocks * sf);
      let bi = 0;
      for (const L of LAYERS) {
        L.block0 = bi;
        for (let q = 0; q < L.outQ; q++, bi++) {
          const base = bi * sf;
          for (let i = 0; i < 4; i++) {
            const o = 4 * q + i;
            buf[base + i] = w[L.b + o];
            buf[base + 4 + i] = L.act ? w[L.a + o] : 0;
            for (let c = 0; c < L.inQ; c++) for (let t = 0; t < 9; t++) for (let j = 0; j < 4; j++) {
              const inC = 4 * c + j; if (inC >= L.nin) continue;
              buf[base + 8 + (c * 9 + t) * 16 + j * 4 + i] = w[L.w + (o * L.nin + inC) * 9 + t];
            }
          }
        }
      }
      const gl = this.gl;
      gl.bindBuffer(gl.UNIFORM_BUFFER, this.ubo);
      gl.bufferData(gl.UNIFORM_BUFFER, buf, gl.STATIC_DRAW);
      this.dn = dn;
    }

    _runTile(rgba, rw, rh) {
      const gl = this.gl;
      gl.bindVertexArray(this.vao);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.bindTexture(gl.TEXTURE_2D, this.tIn);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      gl.viewport(0, 0, rw, rh);
      let src = null;
      for (let l = 0; l < NL; l++) {
        const L = LAYERS[l], first = l === 0, p = first ? this.pFirst : this.pConv, dst = this.arr[l & 1];
        gl.useProgram(p);
        gl.activeTexture(gl.TEXTURE0);
        if (first) gl.bindTexture(gl.TEXTURE_2D, this.tIn); else gl.bindTexture(gl.TEXTURE_2D_ARRAY, src.t);
        gl.uniform1i(p.u('src'), 0); gl.uniform2i(p.u('sz'), rw, rh); gl.uniform1i(p.u('act'), L.act ? 1 : 0);
        for (let q = 0; q < L.outQ; q++) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbos[q]);
          gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, this.ubo, (L.block0 + q) * this.stride, BLOCK_FLOATS * 4);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        src = dst;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fOut);
      gl.viewport(0, 0, rw * 4, rh * 4);
      gl.useProgram(this.pShuf);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, src.t);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.tIn);
      gl.uniform1i(this.pShuf.u('f'), 0); gl.uniform1i(this.pShuf.u('inp'), 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.activeTexture(gl.TEXTURE0);
    }

    /**
     * Upscale rgba (W x H, RGBA8) by 4.
     * onTile({x,y,w,h,data}) gets each tile's 4x pixels for input rect (x,y,w,h): the tile core
     * grown by `margin` input pixels where the image allows. Returns when all tiles are done.
     */
    async run(rgba, W, H, { onTile, onProgress, margin = 2, signal } = {}) {
      if (!this.ok) throw new Error(this.reason);
      const gl = this.gl, nx = Math.ceil(W / CORE), ny = Math.ceil(H / CORE), total = nx * ny;
      const buf = new Uint8Array(TS * TS * 4);
      let done = 0; const t0 = performance.now();
      for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
        if (signal && signal.aborted) throw new DOMException('Cancelled', 'AbortError');
        if (this.lost || gl.isContextLost()) throw new Error('The GPU reset during processing (context lost). Try a smaller image or the Classic engine.');
        const cx = tx * CORE, cy = ty * CORE, cw = Math.min(CORE, W - cx), ch = Math.min(CORE, H - cy);
        const rx = Math.max(0, cx - PAD), ry = Math.max(0, cy - PAD);
        const rw = Math.min(W, cx + cw + PAD) - rx, rh = Math.min(H, cy + ch + PAD) - ry;
        for (let y = 0; y < rh; y++) buf.set(rgba.subarray(((ry + y) * W + rx) * 4, ((ry + y) * W + rx + rw) * 4), y * rw * 4);
        this._runTile(buf.subarray(0, rw * rh * 4), rw, rh);
        const ex = Math.max(rx, cx - margin), ey = Math.max(ry, cy - margin);
        const ew = Math.min(rx + rw, cx + cw + margin) - ex, eh = Math.min(ry + rh, cy + ch + margin) - ey;
        const out = new Uint8Array(ew * 4 * eh * 4 * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fOut);
        gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
        gl.readPixels((ex - rx) * 4, (ey - ry) * 4, ew * 4, eh * 4, gl.RGBA, gl.UNSIGNED_BYTE, out);
        done++;
        if (onTile) await onTile({ x: ex, y: ey, w: ew, h: eh, cx, cy, cw, ch, data: out });
        if (onProgress) {
          const el = performance.now() - t0;
          onProgress(done / total, done < total ? el / done * (total - done) : 0, done, total);
        }
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  }

  SREngine.TILE = CORE; SREngine.PAD = PAD;
  self.SREngine = SREngine;
})();
