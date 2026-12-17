"""Reference PyTorch run of Real-ESRGAN general x4v3 (with optional DNI denoise blend).

Used to verify the browser WebGL2 engine produces the same output.

    python tools/reference_sr.py in.png out.png [denoise_strength]
"""
import sys

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F
from PIL import Image


class SRVGGNetCompact(nn.Module):
    def __init__(self, num_feat=64, num_conv=32, upscale=4):
        super().__init__()
        self.upscale = upscale
        self.body = nn.ModuleList([nn.Conv2d(3, num_feat, 3, 1, 1), nn.PReLU(num_feat)])
        for _ in range(num_conv):
            self.body.append(nn.Conv2d(num_feat, num_feat, 3, 1, 1))
            self.body.append(nn.PReLU(num_feat))
        self.body.append(nn.Conv2d(num_feat, 3 * upscale * upscale, 3, 1, 1))
        self.up = nn.PixelShuffle(upscale)

    def forward(self, x):
        out = x
        for m in self.body:
            out = m(out)
        return self.up(out) + F.interpolate(x, scale_factor=self.upscale, mode="nearest")


def load(dn, x4v3="realesr-general-x4v3.pth", wdn="realesr-general-wdn-x4v3.pth"):
    a = torch.load(x4v3, map_location="cpu", weights_only=True)["params"]
    b = torch.load(wdn, map_location="cpu", weights_only=True)["params"]
    net = SRVGGNetCompact()
    net.load_state_dict({k.replace("upsampler", "up"): dn * a[k] + (1 - dn) * b[k] for k in a})
    return net.eval()


if __name__ == "__main__":
    dn = float(sys.argv[3]) if len(sys.argv) > 3 else 1.0
    img = np.asarray(Image.open(sys.argv[1]).convert("RGB"), dtype=np.float32) / 255
    with torch.no_grad():
        y = load(dn)(torch.from_numpy(img).permute(2, 0, 1)[None])[0]
    out = (y.clamp(0, 1).permute(1, 2, 0).numpy() * 255).round().astype(np.uint8)
    Image.fromarray(out).save(sys.argv[2])
