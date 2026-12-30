#!/usr/bin/env python3
"""Build the tyt万能播放器 app icon set from the chosen artwork.

User 2026-12-30 20:28: 换一个好看的图标。不要绿色。苹果化 --
then picked candidate #2, the dark graphite-glass squircle
with a glowing blue play triangle. That source artwork lives
at build/icon-source.webp; this script only crops / masks /
resizes it (no redesign, no green) into:
  build/icon.png            512x512
  build/icon.ico            16/24/32/48/64/128/256
                            (exe, installer, file associations)
  resources/icon.png        256x256 (window / taskbar)
  src/renderer/assets/icon.png 256x256 (top bar, empty state,
                            About logo)
The source is a glass squircle on a black backdrop: crop to
the squircle's bounding square, then apply a superellipse
alpha mask so the black corners become transparent and the
icon reads as a standard macOS-style squircle at every size.
Run: python3 scripts/make-icon.py
"""
import os

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOURCE = os.path.join(ROOT, 'build', 'icon-source.webp')


def squircle_mask(size, inset_ratio=0.012, exponent=4.4):
    """Superellipse alpha mask (|x|^n+|y|^n<=1)."""
    mask = Image.new('L', (size, size), 0)
    px = mask.load()
    c = size / 2
    r = c * (1 - inset_ratio * 2)
    for y in range(size):
        dy = abs((y + 0.5 - c) / r)
        for x in range(size):
            dx = abs((x + 0.5 - c) / r)
            if dx ** exponent + dy ** exponent <= 1:
                px[x, y] = 255
    return mask


def content_bbox(im):
    """Bounding box of the glass squircle (backdrop is black)."""
    w, h = im.size
    px = im.load()
    cols = [x for x in range(w)
            if any(sum(px[x, y]) > 60 for y in range(0, h, 4))]
    rows = [y for y in range(h)
            if any(sum(px[x, y]) > 60 for x in range(0, w, 4))]
    return cols[0], rows[0], cols[-1], rows[-1]


def render(master, size):
    return master.resize((size, size), Image.LANCZOS)


def main():
    src = Image.open(SOURCE).convert('RGB')
    x0, y0, x1, y1 = content_bbox(src)
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    # Square crop around the squircle with a hair of breathing
    # room so the glass rim is not clipped by the mask.
    side = max(x1 - x0, y1 - y0) * 1.015
    box = (round(cx - side / 2), round(cy - side / 2),
           round(cx + side / 2), round(cy + side / 2))
    crop = src.crop(box).convert('RGBA')
    side_px = min(crop.size)
    crop = crop.crop(((crop.size[0] - side_px) // 2,
                      (crop.size[1] - side_px) // 2,
                      (crop.size[0] - side_px) // 2 + side_px,
                      (crop.size[1] - side_px) // 2 + side_px))
    crop.putalpha(squircle_mask(side_px))
    master = crop.resize((1024, 1024), Image.LANCZOS)
    render(master, 512).save(os.path.join(ROOT, 'build', 'icon.png'))
    sizes = [16, 24, 32, 48, 64, 128, 256]
    render(master, 512).save(
        os.path.join(ROOT, 'build', 'icon.ico'),
        sizes=[(s, s) for s in sizes])
    os.makedirs(os.path.join(ROOT, 'resources'), exist_ok=True)
    render(master, 256).save(
        os.path.join(ROOT, 'resources', 'icon.png'))
    assets = os.path.join(ROOT, 'src', 'renderer', 'assets')
    os.makedirs(assets, exist_ok=True)
    render(master, 256).save(os.path.join(assets, 'icon.png'))
    print('icon written from build/icon-source.webp: '
          'build/icon.png build/icon.ico resources/icon.png '
          'src/renderer/assets/icon.png')


if __name__ == '__main__':
    main()
