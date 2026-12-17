# Roblox Image Enhancer Studio

A browser app that makes Roblox screenshots sharper, cleaner and higher resolution without redrawing them.
Drop a screenshot in, pick a preset and scale, press **GENERATE**, compare with the split slider, and download PNG or JPG.

**Golden rule:** enhance the original, never recreate it. Every design decision below follows from that.

## Run it

It is a static site with no build step and no API keys.

```bash
cd roblox-image-enhancer-studio
python3 -m http.server 8080        # any static server works
# open http://localhost:8080
```

You can deploy the folder as-is to GitHub Pages, Netlify, Vercel static or Cloudflare Pages.
It must be served over http(s), because the app loads a Web Worker and the model files. It will not run from `file://`.

## What actually runs

| Stage | What it does | Where |
|---|---|---|
| 1. Analyse | Resolution, aspect ratio, format. Noise σ (Immerkær estimator on non-edge pixels). JPEG blockiness (8×8 grid steps vs elsewhere). Edge sharpness (Laplacian variance). Lighting class and neon detection. Suggests a preset. | Worker (CPU) |
| 2. Prepare | Light deblocking across the 8×8 grid, only where JPEG blocking was detected. Edge-preserving denoise (self-guided filter, He et al.) in YCbCr: gentle on luma, stronger on chroma. | Worker |
| 3. Upscale | **AI:** Real-ESRGAN *general x4v3* (SRVGGNetCompact, 1.2M params) runs on the GPU through WebGL2 in 256 px tiles. **Classic:** separable Lanczos-3 with anti-ringing. | GPU / worker |
| 4. Fidelity lock (AI only) | Low-pass back-projection. Every s×s block of the result is pushed to average back to the original pixel, using the residual after a σ=0.8 Gaussian. The network may refine edges, but cannot move shapes, shift colours or add structure larger than about a pixel of the original. | Worker |
| 5. Detail, light, colour | Luma-only unsharp mask with a noise threshold and a min/max **halo guard**. Mid-radius micro-contrast. Optional local contrast from a heavily blurred base layer. Shadow lift, plus a night lift that only acts in dark regions. Vibrance that boosts muted colours and leaves saturated ones alone. Optional mild cinematic curve and split tone. Hue is preserved; luma changes are applied as ratios. | Worker |
| 6. Output | PNG or JPG (quality 60–100), encoded off the main thread. The original file is never modified. | Worker |

The app is honest about which engine ran. The result panel says *Real-ESRGAN x4v3 (AI, GPU)* or *Lanczos-3 (classic)*.
It also reports a **fidelity score**: the PSNR between the result, scaled back down, and your original.

### Controls → pipeline

* **Upscaling**: Original / 2X / 4X. The network always computes ×4. For 2X and Original, its output is area-downsampled, which acts as supersampling and cleans up aliasing and JPEG noise. Options too large for the browser's memory are disabled, with an explanation.
* **Denoising** maps to the official Real-ESRGAN "denoise strength" blend (DNI). The *x4v3* and *wdn-x4v3* weights are interpolated in the browser. It also sets the pre-denoise strength.
* **Detail**, **Sharpness**, **Lighting** and **Colour** map to stage 5. On the AI path, sharpening is scaled down because the network already sharpens.
* **AI strength · Balanced** blends 65 % network with 35 % Lanczos. Use it on UI- or text-heavy shots.
* **Face preservation**: *Strict* is the only active mode (see below).

## Research summary: model choice

| Candidate | Verdict for this app |
|---|---|
| **Real-ESRGAN general x4v3** (BSD-3) | **Chosen.** Trained for real-world degradations: blur, noise, JPEG. Small enough (2.4 MB per checkpoint as fp16) to run in a browser on the GPU. Has an official denoise-strength blend. Clean flat CG surfaces, like Roblox's, suit it well. |
| Real-ESRGAN x4plus (RRDBNet, BSD-3) | Better texture on large clean images, but 16.7M params and about 14× the compute: too heavy for browsers. **Offered in the optional backend.** |
| SwinIR / HAT (Apache-2.0) | Best PSNR on clean bicubic benchmarks, but transformer attention is slow and memory-heavy in WebGL/WASM. The real-world GAN variants hallucinate like Real-ESRGAN. Not worth the cost here; a good addition for the backend later. |
| SUPIR | A diffusion model (SDXL-based) that *generates* plausible detail. It directly violates "do not recreate", needs 12+ GB VRAM, and has non-commercial licence terms. **Rejected.** |
| GFPGAN / CodeFormer | Face restorers trained on *human* photos. They would repaint a Roblox face decal as a human-like face, and CodeFormer is non-commercial. **Deliberately not shipped.** The UI shows the option disabled, with the reason. |
| Lanczos-3, guided filter, unsharp mask, local contrast | Deterministic and identity-safe. Used for the Classic engine and for all finishing on both engines. |

### Browser runtime choice

ONNX Runtime Web would need ~10–20 MB of WASM/JSEP files, and its WebGPU backend is not available everywhere (older Safari, many Android browsers).
This network is a plain stack of 3×3 convolutions, so it is implemented directly in WebGL2 instead (`js/sr-gl.js`, ~250 lines):

* Feature maps live in RGBA16F texture arrays (16 layers × 4 channels = 64).
* Each draw computes 4 output channels; its 576 weights sit in a uniform-buffer range.
* Tiles are 256 px with 16 px of context, so GPU memory stays fixed whatever the image size.

The implementation was verified against PyTorch (`tools/reference_sr.py`). It matches within 1/255 (PSNR 63 dB), including the denoise blend.

## Test results

`tools/run_tests.cjs` runs the real app in headless Chromium on eight original procedurally drawn scenes (`js/sample.js`):
daytime, dark garage, night, avatar close-up, crowd, JDM-style car, neon street, and heavy UI/text.

Each scene is degraded on purpose: rendered at 1280×720, area-downscaled ×4 to 320×180, and JPEG-compressed at q70.
It is then enhanced ×4 with the suggested preset and compared with the 1280×720 ground truth.
See `TESTING.md` for the full table and observations.

## Limitations (please read)

* **Tiny text can be reshaped.** On glyphs only ~5 px tall in the input, the network sometimes produces a different glyph shape (an "86" drifting toward "B6"). This happened under every model setting tested. The fidelity lock cannot catch it, because the change is smaller than an original pixel. For UI/text-heavy screenshots use *AI strength: Balanced*, *Original* or *2X* scale, or the *Classic* engine. On normal 1080p screenshots, in-game text is much larger and survives fine.
* The test scenes are original drawings that imitate a blocky game style. They are not real Roblox captures, so check results on your own screenshots.
* **Speed** depends on your GPU. The network needs ~2.5 GFLOP per input pixel, so a 1080p screenshot is roughly 5 TFLOP. Expect seconds on a desktop GPU, tens of seconds on integrated graphics, and longer on phones. The headless software renderer used for testing manages a 320×180 image in ~20 s.
* **Memory:** inputs up to 16 MP. Outputs up to ~36 MP on desktop and ~16.7 MP on iPhone/iPad, so 4X of a 1080p shot needs a desktop browser. Larger options are disabled in the UI.
* No WebGL2 (or no float render targets) means the AI engine is disabled and Classic is used. The UI says so.
* Downloads inside the Claude artifact viewer go through the platform's download prompt. The standalone site uses a normal browser download.

## Optional backend (`backend/`)

`backend/server.py` is a FastAPI server and batch CLI. It uses PyTorch and runs on CUDA when available, otherwise on CPU.
It offers the same compact model and **RealESRGAN_x4plus**, with the same fidelity lock. Weights download on first use into `backend/weights/` (git-ignored).

```bash
cd backend && pip install -r requirements.txt
uvicorn server:app --host 127.0.0.1 --port 8000          # POST /enhance, GET /health
python server.py ~/Pictures/roblox out/ --scale 4 --model x4plus   # batch a folder
```

The server only accepts browser requests from localhost origins (CORS). It rejects images over 16 MP.
The web app does not call it: the Claude artifact sandbox blocks network requests. Use it for batches or heavier models on your own machine.

## Files

```
index.html            UI and styles
js/app.js             UI state, viewer (split slider, zoom, pan, pinch, fullscreen), orchestration, history, download
js/sr-gl.js           Real-ESRGAN x4v3 on WebGL2 (tiled)
js/worker.js          analysis, prepare, Lanczos, fidelity lock, finishing, encoding
js/sample.js          procedural test scenes / built-in sample
models/*.f16.json     Real-ESRGAN general x4v3 and wdn-x4v3 weights (fp16, base64 in JSON so any static host serves them; SHA-256 checked on load), BSD-3
tools/                weight export, PyTorch reference, WebGL check page, end-to-end tests
backend/              optional PyTorch server / batch CLI
```

## Credits

Real-ESRGAN © 2021 Xintao Wang, BSD-3-Clause: https://github.com/xinntao/Real-ESRGAN.
The weights are redistributed unmodified apart from conversion to fp16.
