# Test report

## Setup

All runs use `tools/run_tests.cjs`, which drives the real app in headless Chromium.
The GPU is the SwiftShader software renderer, so absolute speed here is far below a real GPU.

* **Scenes:** eight original, procedurally drawn blocky-game scenes (`js/sample.js`): daytime, dark garage, night, avatar close-up, crowd, JDM-style car, neon street, UI and text overlay. They imitate the Roblox look but are not real Roblox captures.
* **Degradation:** ground truth is rendered at 1280×720, area-downscaled by 4 (320×180) or by 2 (640×360), and saved as JPEG q70. The app then enhances it back to 1280×720 with the preset its analysis suggests.
* **Metrics:**
  * PSNR against the ground truth.
  * GMS, gradient-magnitude similarity. It tracks edges and detail; 1.0 means identical.
  * Fidelity: PSNR of the result, scaled back down, against the input. It measures how far the result strays from your original.

## Engine verification

The WebGL2 network was compared with the PyTorch reference (`tools/reference_sr.py`) on the same image.
The maximum difference was 1/255 (PSNR 63–64 dB), at denoise blends 1.0 and 0.5.

## Results: 4× degradation (320×180 → 1280×720), hardest case

| Scene | Preset | PSNR bicubic → AI | GMS bicubic → AI | Classic GMS | Fidelity (AI) |
|---|---|---|---|---|---|
| Daytime | Natural HD | 24.73 → **28.20** | 0.852 → **0.891** | 0.852 | 33.1 dB |
| Dark garage | Night Scene | 28.84 → 26.76 ¹ | 0.948 → **0.955** | 0.949 | 29.1 dB |
| Night | Night Scene | 27.42 → 26.99 ¹ | 0.925 → **0.949** | 0.926 | 29.5 dB |
| Avatar close-up | Clean & Detailed | 27.79 → **30.19** | 0.970 → **0.973** | 0.972 | 36.0 dB |
| Crowd | Clean & Detailed | 29.05 → **29.97** | 0.927 → **0.936** | 0.927 | 36.2 dB |
| JDM car | Clean & Detailed | 28.97 → **32.22** | 0.930 → **0.953** | 0.932 | 35.3 dB |
| Neon street | Night Scene | 22.87 → **25.00** | 0.853 → **0.922** | 0.850 | 29.2 dB |
| UI + text | Natural HD | 23.18 → **24.20** | 0.819 → **0.872** | 0.817 | 31.2 dB |

¹ The Night Scene preset lifts shadow detail on purpose, so it no longer matches the darker ground truth pixel for pixel. Classic shows the same drop (26.5 and 26.3 dB). Its edge similarity still improves.

## Results: 2× degradation (640×360 → 1280×720), closer to real use

| Scene | Preset | PSNR bicubic → AI | GMS bicubic → AI |
|---|---|---|---|
| Night | Night Scene | 31.84 → 29.86 ¹ | 0.951 → **0.975** |
| UI + text | Natural HD | 27.51 → **30.78** | 0.885 → **0.947** |
| Dark garage | Night Scene | 33.52 → 28.92 ¹ | 0.967 → **0.971** |

## Checklist (visual inspection of the crops)

| Check | Result |
|---|---|
| Faces recognisable | Yes. Eyes, smiles and flat-mouth decals keep their shape; edges get cleaner. On very small faces at 4× (a 10 px head), the mouth line can thicken slightly. |
| Accessories unchanged | Yes. Caps, hair blocks and their colours are kept. |
| Car shapes intact | Yes. Silhouettes, windows, stripe and spoiler all match the ground truth. |
| Background geometry | Unchanged. Very faint floor grid lines erased by the downscale are *not* re-invented. |
| Text | Large and medium text (signs, chat, leaderboard, "86" at 2×) is clearly sharper and correct. **Tiny text, about 5 px tall at 4×, can be reshaped**, e.g. "86" drifting toward "B6"/"00". This occurs in the raw network output under every denoise setting tried, so it comes from the network itself. *Balanced* AI strength softens it but does not remove it. |
| Lighting natural | Yes for Preserve and Subtle. Night Scene brightens shadows moderately (it was reduced after the first test round). |
| Hallucinations | None at the object level. Small effects: wheel rims at 4× come out with more contrast than the ground truth (the average is preserved). |

## Changes made because of testing

1. **Halo guard.** Sharpening and micro-contrast are now both clamped to the local min/max range. Before, micro-contrast ran after the guard and drew a dark outline around hair.
2. **AI-path sharpening** reduced to 25 % of the classic amount, since the network already sharpens. The Clean & Detailed preset now uses Low sharpening.
3. **Night and shadow lift** reduced (night 0.22 → 0.12). The first round pushed brightness too far from the original.
4. **AI strength: Balanced** added (65 % network, 35 % Lanczos) for text- and UI-heavy shots.
5. **Fidelity lock** kept at σ = 0.8. A sharper residual (σ = 0.5) lowered both PSNR and GMS in every scene (measured in a parameter sweep with the backend implementation during development).

## Reproduce

```bash
python3 -m http.server 8765 &            # from roblox-image-enhancer-studio/
node tools/run_tests.cjs out              # all scenes, AI, 4x degradation
node tools/run_tests.cjs out "" classic   # classic engine
node tools/run_tests.cjs out ui,night ai 0.65   # AI strength Balanced
node tools/run_tests.cjs out night,ui ai 1 2    # 2x degradation
```

Each run writes `out/<scene>-<engine>.png`: bicubic input | enhanced | ground truth.
It also writes `out/results-*.json`. Playwright and Chromium are required.
