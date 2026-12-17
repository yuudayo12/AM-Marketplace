"""Optional backend for heavier AI upscaling on an NVIDIA GPU (or CPU, slowly).

The browser app already runs Real-ESRGAN general x4v3 on the GPU. This server adds
RealESRGAN_x4plus (RRDBNet, 16.7M params, BSD-3), which reconstructs fine texture
better on large, clean screenshots, and has no browser memory limits. It applies the
same fidelity lock as the browser (low-pass back-projection to the original), so
the result still averages back to your original image.

Run:
    pip install -r requirements.txt
    uvicorn server:app --host 127.0.0.1 --port 8000
API:
    POST /enhance  multipart: file=<image>, scale=1|2|4, model=compact|x4plus, denoise=0..1, fidelity=0..1
                   -> image/png
    GET  /health   -> device and loaded models
CLI (batch a folder, no server):
    python server.py in_dir out_dir --scale 4 --model x4plus
"""
import argparse
import io
import math
import pathlib
import urllib.request

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F
from PIL import Image, ImageOps

HERE = pathlib.Path(__file__).parent
WEIGHTS = HERE / "weights"
URLS = {
    "x4plus": "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth",
    "x4v3": "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth",
    "wdn": "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-wdn-x4v3.pth",
}
DEVICE = torch.device("cuda" if torch.cuda.is_available() else "cpu")
HALF = DEVICE.type == "cuda"


# ---------------- architectures (from Real-ESRGAN / BasicSR, BSD-3) ----------------
class SRVGGNetCompact(nn.Module):
    def __init__(self, num_feat=64, num_conv=32, upscale=4):
        super().__init__()
        self.upscale = upscale
        self.body = nn.ModuleList([nn.Conv2d(3, num_feat, 3, 1, 1), nn.PReLU(num_feat)])
        for _ in range(num_conv):
            self.body += [nn.Conv2d(num_feat, num_feat, 3, 1, 1), nn.PReLU(num_feat)]
        self.body.append(nn.Conv2d(num_feat, 3 * upscale * upscale, 3, 1, 1))
        self.upsampler = nn.PixelShuffle(upscale)

    def forward(self, x):
        out = x
        for m in self.body:
            out = m(out)
        return self.upsampler(out) + F.interpolate(x, scale_factor=self.upscale, mode="nearest")


class RDB(nn.Module):
    def __init__(self, nf=64, gc=32):
        super().__init__()
        self.conv1 = nn.Conv2d(nf, gc, 3, 1, 1)
        self.conv2 = nn.Conv2d(nf + gc, gc, 3, 1, 1)
        self.conv3 = nn.Conv2d(nf + 2 * gc, gc, 3, 1, 1)
        self.conv4 = nn.Conv2d(nf + 3 * gc, gc, 3, 1, 1)
        self.conv5 = nn.Conv2d(nf + 4 * gc, nf, 3, 1, 1)
        self.lrelu = nn.LeakyReLU(0.2, True)

    def forward(self, x):
        x1 = self.lrelu(self.conv1(x))
        x2 = self.lrelu(self.conv2(torch.cat((x, x1), 1)))
        x3 = self.lrelu(self.conv3(torch.cat((x, x1, x2), 1)))
        x4 = self.lrelu(self.conv4(torch.cat((x, x1, x2, x3), 1)))
        return self.conv5(torch.cat((x, x1, x2, x3, x4), 1)) * 0.2 + x


class RRDB(nn.Module):
    def __init__(self, nf=64, gc=32):
        super().__init__()
        self.rdb1, self.rdb2, self.rdb3 = RDB(nf, gc), RDB(nf, gc), RDB(nf, gc)

    def forward(self, x):
        return self.rdb3(self.rdb2(self.rdb1(x))) * 0.2 + x


class RRDBNet(nn.Module):
    def __init__(self, nf=64, nb=23, gc=32):
        super().__init__()
        self.conv_first = nn.Conv2d(3, nf, 3, 1, 1)
        self.body = nn.Sequential(*[RRDB(nf, gc) for _ in range(nb)])
        self.conv_body = nn.Conv2d(nf, nf, 3, 1, 1)
        self.conv_up1 = nn.Conv2d(nf, nf, 3, 1, 1)
        self.conv_up2 = nn.Conv2d(nf, nf, 3, 1, 1)
        self.conv_hr = nn.Conv2d(nf, nf, 3, 1, 1)
        self.conv_last = nn.Conv2d(nf, 3, 3, 1, 1)
        self.lrelu = nn.LeakyReLU(0.2, True)

    def forward(self, x):
        feat = self.conv_first(x)
        feat = feat + self.conv_body(self.body(feat))
        feat = self.lrelu(self.conv_up1(F.interpolate(feat, scale_factor=2, mode="nearest")))
        feat = self.lrelu(self.conv_up2(F.interpolate(feat, scale_factor=2, mode="nearest")))
        return self.conv_last(self.lrelu(self.conv_hr(feat)))


def _weights(name):
    WEIGHTS.mkdir(exist_ok=True)
    p = WEIGHTS / URLS[name].rsplit("/", 1)[1]
    if not p.exists():
        print("downloading", URLS[name])
        urllib.request.urlretrieve(URLS[name], p)
    sd = torch.load(p, map_location="cpu", weights_only=True)
    return sd.get("params_ema", sd.get("params", sd))


_cache = {}


def get_model(model, denoise):
    key = (model, round(denoise, 2))
    if key not in _cache:
        if model == "x4plus":
            net = RRDBNet()
            net.load_state_dict(_weights("x4plus"))
        else:
            a, b = _weights("x4v3"), _weights("wdn")
            net = SRVGGNetCompact()
            net.load_state_dict({k: denoise * a[k] + (1 - denoise) * b[k] for k in a})
        net = net.eval().to(DEVICE)
        _cache[key] = net.half() if HALF else net
    return _cache[key]


# ---------------- inference + fidelity lock ----------------
@torch.no_grad()
def upscale4(net, x, tile=384, pad=16):
    """x: 1x3xHxW float in 0..1 -> 1x3x4Hx4W, tiled to bound memory."""
    _, _, h, w = x.shape
    out = torch.zeros(1, 3, h * 4, w * 4, device=x.device, dtype=x.dtype)
    for y0 in range(0, h, tile):
        for x0 in range(0, w, tile):
            y1, x1 = min(h, y0 + tile), min(w, x0 + tile)
            ya, xa, yb, xb = max(0, y0 - pad), max(0, x0 - pad), min(h, y1 + pad), min(w, x1 + pad)
            o = net(x[:, :, ya:yb, xa:xb])
            out[:, :, y0 * 4:y1 * 4, x0 * 4:x1 * 4] = o[:, :, (y0 - ya) * 4:(y1 - ya) * 4, (x0 - xa) * 4:(x1 - xa) * 4]
    return out


def gauss(x, sigma=0.8):
    r = max(1, math.ceil(sigma * 3))
    k = torch.exp(-torch.arange(-r, r + 1, dtype=x.dtype, device=x.device) ** 2 / (2 * sigma * sigma))
    k = (k / k.sum()).view(1, 1, 1, -1).repeat(3, 1, 1, 1)
    x = F.conv2d(F.pad(x, (r, r, 0, 0), mode="replicate"), k, groups=3)
    return F.conv2d(F.pad(x, (0, 0, r, r), mode="replicate"), k.transpose(2, 3), groups=3)


def fidelity_lock(out, ref, s, strength=1.0, iters=2):
    """Low-pass back-projection: make every s x s block of `out` average back to `ref`."""
    for _ in range(iters):
        down = F.avg_pool2d(out, s) if s > 1 else out
        res = gauss(ref - down)
        up = F.interpolate(res, scale_factor=s, mode="bilinear", align_corners=False) if s > 1 else res
        out = out + strength * up
    return out.clamp(0, 1)


def enhance(img: Image.Image, scale=4, model="compact", denoise=0.5, fidelity=1.0) -> Image.Image:
    img = ImageOps.exif_transpose(img).convert("RGB")
    x = torch.from_numpy(np.asarray(img, dtype=np.float32) / 255).permute(2, 0, 1)[None].to(DEVICE)
    net = get_model(model, denoise)
    y = upscale4(net, x.half() if HALF else x).float().clamp(0, 1)
    if scale != 4:
        y = F.avg_pool2d(y, 4 // scale)
    if fidelity > 0:
        y = fidelity_lock(y, x, scale, fidelity)
    arr = (y[0].permute(1, 2, 0).cpu().numpy() * 255 + 0.5).astype(np.uint8)
    return Image.fromarray(arr)


# ---------------- HTTP API ----------------
try:
    from fastapi import FastAPI, File, Form, HTTPException, UploadFile
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import Response

    app = FastAPI(title="Roblox Image Enhancer Studio backend")
    # only local pages may call it; widen deliberately if you host the front end elsewhere
    app.add_middleware(CORSMiddleware, allow_origin_regex=r"https?://(localhost|127\.0\.0\.1)(:\d+)?", allow_methods=["*"], allow_headers=["*"])

    @app.get("/health")
    def health():
        return {"device": str(DEVICE), "half": HALF, "loaded": [f"{m}@{d}" for m, d in _cache]}

    @app.post("/enhance")
    async def enhance_api(file: UploadFile = File(...), scale: int = Form(4), model: str = Form("compact"),
                          denoise: float = Form(0.5), fidelity: float = Form(1.0)):
        if scale not in (1, 2, 4) or model not in ("compact", "x4plus"):
            raise HTTPException(400, "scale must be 1, 2 or 4; model compact or x4plus")
        data = await file.read()
        try:
            img = Image.open(io.BytesIO(data))
        except Exception:
            raise HTTPException(400, "not a readable image")
        if img.width * img.height > 16_000_000:
            raise HTTPException(413, "image over 16 megapixels")
        out = enhance(img, scale, model, min(1, max(0, denoise)), min(1, max(0, fidelity)))
        buf = io.BytesIO()
        out.save(buf, "PNG")
        return Response(buf.getvalue(), media_type="image/png")
except ImportError:  # CLI use without FastAPI installed
    app = None


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Batch-enhance a folder of screenshots")
    ap.add_argument("src")
    ap.add_argument("dst")
    ap.add_argument("--scale", type=int, default=4, choices=[1, 2, 4])
    ap.add_argument("--model", default="compact", choices=["compact", "x4plus"])
    ap.add_argument("--denoise", type=float, default=0.5)
    ap.add_argument("--fidelity", type=float, default=1.0)
    a = ap.parse_args()
    src, dst = pathlib.Path(a.src), pathlib.Path(a.dst)
    dst.mkdir(parents=True, exist_ok=True)
    files = [src] if src.is_file() else sorted(p for p in src.iterdir() if p.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp"))
    for p in files:
        out = enhance(Image.open(p), a.scale, a.model, a.denoise, a.fidelity)
        out.save(dst / f"{p.stem}-enhanced-{a.scale}x.png")
        print(p.name, "->", out.size)
