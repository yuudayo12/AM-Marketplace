"""Convert Real-ESRGAN SRVGGNetCompact .pth checkpoints to the flat fp16 files the browser engine reads.

Usage:
    python tools/export_weights.py realesr-general-x4v3.pth models/realesr-general-x4v3.f16.json
    python tools/export_weights.py realesr-general-wdn-x4v3.pth models/realesr-general-wdn-x4v3.f16.json

Checkpoints: https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.5.0 (BSD-3-Clause).

Output: JSON {format, values, sha256, data}; data is base64 of little-endian float16,
for conv layer l = 0..33:
    weight[out][in][3][3], bias[out], then prelu[64] for l < 33.
Layer 0 is 3->64, layers 1..32 are 64->64, layer 33 is 64->48 (pixel shuffle x4 follows).
"""
import base64
import hashlib
import json
import sys

import numpy as np
import torch


def export(src, dst):
    sd = torch.load(src, map_location="cpu", weights_only=True)
    p = sd.get("params", sd)
    parts = []
    for l in range(34):
        parts.append(p[f"body.{2 * l}.weight"].numpy().ravel())
        parts.append(p[f"body.{2 * l}.bias"].numpy().ravel())
        if l < 33:
            parts.append(p[f"body.{2 * l + 1}.weight"].numpy().ravel())
    raw = np.concatenate(parts).astype("<f2").tobytes()
    # JSON + base64 so any static host (including Claude artifacts) serves it; lossless
    with open(dst, "w") as f:
        json.dump({"format": "float16-le-base64", "layout": "see tools/export_weights.py", "values": len(raw) // 2,
                   "sha256": hashlib.sha256(raw).hexdigest(), "data": base64.b64encode(raw).decode()}, f)
    print(dst, len(raw) // 2, "values")


if __name__ == "__main__":
    export(sys.argv[1], sys.argv[2])
