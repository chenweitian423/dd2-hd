"""Prepare AI-redrawn HD-2D scene panoramas for the web engine.

Input : art_src/*.png (2368x1728 raw generations; bottom rows contain leftovers from the NES
        reference such as the HUD/story text band -> replaced by stretching road rows above).
Output: web/assets/m1_s*.png (1280x960, 4:3, top 0..190 NES-row area of each screen).
"""
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "art_src"
DST = ROOT / "web" / "assets"
DST.mkdir(parents=True, exist_ok=True)

JOBS = [("dd2_m1_street", "m1_s0.png"), ("dd2_m1_skyline", "m1_s1.png")]


def clean_bottom(im: Image.Image) -> Image.Image:
    """Rows >= 1600 of the raw generations hold leftovers from the NES reference (white road
    markings / black HUD band / garbled text). Replace them with a ping-pong tiled strip of the
    clean road rows just above (1560..1600)."""
    w, h = im.size
    y_fill, y_band = 1600, 1560
    band = im.crop((0, y_band, w, y_fill))
    step = y_fill - y_band
    out = im.copy()
    y = y_fill
    flip = False
    while y < h:
        take = min(step, h - y)
        if flip:
            seg = band.transpose(Image.FLIP_TOP_BOTTOM).crop((0, step - take, w, step))
        else:
            seg = band.crop((0, 0, w, take))
        out.paste(seg, (0, y))
        y += take
        flip = not flip
    print(f"  cleaned rows {y_fill}..{h} from ping-pong band {y_band}..{y_fill}")
    return out


for src_name, dst_name in JOBS:
    src = SRC / f"{src_name}.png"
    im = Image.open(src).convert("RGB")
    print(src_name, im.size)
    im = clean_bottom(im)
    im = im.resize((1280, 960), Image.LANCZOS)
    out = DST / dst_name
    im.save(out, "PNG", optimize=True)
    print("  ->", out, out.stat().st_size, "bytes")
