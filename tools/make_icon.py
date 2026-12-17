"""Render the iLock app icon and publish it to the client/server UIs.

The master artwork lives in tools/icons/icon.svg (Google app style: blue
squircle, white Material Symbols Rounded lock, four-color Google keyhole).

Requirements (development-time only):
    python -m pip install pillow resvg-py

Usage:
    python tools/make_icon.py
"""
from io import BytesIO
from pathlib import Path
import shutil

import resvg_py
from PIL import Image

ROOT = Path(__file__).resolve().parent
ICON_DIR = ROOT / "icons"
MASTER = ICON_DIR / "icon.svg"
PNG_SIZES = [(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (24, 24), (16, 16)]


def render(size: int) -> Image.Image:
    data = resvg_py.svg_to_bytes(svg_path=str(MASTER), width=size, height=size)
    return Image.open(BytesIO(data)).convert("RGBA")


def main() -> None:
    ICON_DIR.mkdir(parents=True, exist_ok=True)
    # Windows/Explorer PNG + multi-resolution ICO. Each ICO frame is scaled
    # from a 1024px render so the lock and keyhole stay crisp in the taskbar.
    master_png = render(1024)
    png = master_png.resize((256, 256), Image.Resampling.LANCZOS)
    png.save(ICON_DIR / "icon.png", optimize=True)
    ico_frames = [master_png.resize(s, Image.Resampling.LANCZOS) for s in PNG_SIZES]
    ico_frames[0].save(
        ICON_DIR / "icon.ico",
        format="ICO",
        sizes=PNG_SIZES,
        append_images=ico_frames[1:],
    )

    renderer = ROOT.parent / "client" / "src" / "renderer"
    web = ROOT.parent / "server" / "web"
    for name in ("icon.png", "icon.ico", "icon.svg"):
        src = ICON_DIR / name
        shutil.copyfile(src, renderer / name)
        if name != "icon.ico":
            shutil.copyfile(src, web / name)
    print(f"icon written: {ICON_DIR / 'icon.png'}, {ICON_DIR / 'icon.ico'} (+ client/server copies)")


if __name__ == "__main__":
    main()
