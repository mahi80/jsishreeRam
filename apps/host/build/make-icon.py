"""Turn any source image into a Windows multi-size icon.ico for electron-builder.

Usage:  python make_icon.py <source-image> [out.ico]

Pads to square rather than cropping - the source is a full figure plus a
caption, and cropping to a square would cut one or the other off. The padding
colour is sampled from the image border so it reads as one background instead
of black bars.
"""

import sys
from collections import Counter
from pathlib import Path

from PIL import Image, ImageFilter

# Windows picks the nearest size; 256 is what the installer and the Store use,
# 16/20/24/32 are the taskbar, tray and Alt-Tab sizes that actually get seen.
SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]


def border_colour(img: Image.Image) -> tuple:
    """Most common pixel around the edge - the background this art sits on."""
    w, h = img.size
    px = img.load()
    edge = []
    step = max(1, min(w, h) // 64)
    for x in range(0, w, step):
        edge.append(px[x, 0])
        edge.append(px[x, h - 1])
    for y in range(0, h, step):
        edge.append(px[0, y])
        edge.append(px[w - 1, y])
    return Counter(edge).most_common(1)[0][0]


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    src = Path(sys.argv[1])
    if not src.is_file():
        print(f"not a file: {src}")
        return 1
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else src.with_name("icon.ico")

    img = Image.open(src).convert("RGBA")
    w, h = img.size
    print(f"source: {src.name}  {w}x{h}")

    if w != h:
        side = max(w, h)
        bg = border_colour(img)
        canvas = Image.new("RGBA", (side, side), bg)
        canvas.paste(img, ((side - w) // 2, (side - h) // 2), img)
        img = canvas
        print(f"padded to {side}x{side} with border colour {bg}")

    # Build one clean 256 master and let every other size derive from it.
    native = img.size[0]
    if native == 256:
        master = img
    else:
        master = img.resize((256, 256), Image.LANCZOS)
        if native < 256:
            # Upscaling from a small source is soft, and 256 is the size the
            # installer and Explorer's large-icon view actually show. A light
            # unsharp mask buys back most of the edge definition without
            # ringing; it cannot invent detail the source never had.
            master = master.filter(ImageFilter.UnsharpMask(radius=1.6, percent=95, threshold=3))
            print(f"NOTE: source is only {native}px - 256 is upscaled and sharpened, not native")
    out.parent.mkdir(parents=True, exist_ok=True)
    master.save(out, format="ICO", sizes=[(s, s) for s in SIZES])

    written = Image.open(out)
    print(f"wrote {out}  ({out.stat().st_size} bytes)")
    print("sizes:", sorted(written.info.get("sizes", [])))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
