#!/usr/bin/env python3
"""Build the tyt万能播放器 app icon set from the chosen artwork.

User 2026-12-30 20:28 picked candidate #2, the dark
graphite-glass squircle with a glowing blue play triangle.
21:09 feedback: 「桌面图标也没改啊。而且选的是透明的。
怎么变成黑色。」 Root cause: the source webp has NO alpha
channel at all (RGB on a black backdrop) and the glass body
itself is near-black, so at desktop size the masked icon read
as a black square, not transparent glass. Fix here:
  - lift the near-black glass body to a slate blue-grey floor
    (bright triangle / highlights untouched),
  - make the dark glass slightly translucent (alpha < 255)
    so the wallpaper genuinely shows through,
  - leave a transparent margin around the squircle
    (macOS-style), corners fully transparent, and keep the
    RGB under transparent pixels slate (no black fringe).
Outputs:
  build/icon.png            512x512
  build/icon.ico            16/24/32/48/64/128/256
                            (exe, installer, file associations;
                            also shipped as resources/app-icon.ico
                            for shortcuts -- see installer.nsh)
  resources/icon.png        256x256 (window / taskbar)
  src/renderer/assets/icon.png 256x256 (top bar, empty state,
                            About logo)
Run: python3 scripts/make-icon.py
"""
import os

from PIL import Image, ImageChops

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOURCE = os.path.join(ROOT, 'build', 'icon-source.webp')
GLASS_FLOOR = (58, 76, 102)  # slate blue-grey, never black/green


def squircle_mask(size, scale=0.995, exponent=4.4):
    """Superellipse alpha mask (|x|^n+|y|^n<=1)."""
    mask = Image.new('L', (size, size), 0)
    px = mask.load()
    c = size / 2
    r = c * scale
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


def glassify(im):
    """Near-black glass -> translucent slate glass.

    Dark pixels are pulled toward GLASS_FLOOR and given
    alpha ~0.86 so the desktop shows through; bright pixels
    (play triangle, rim highlights) stay opaque and vivid.
    """
    out = Image.new('RGBA', im.size)
    sp, op = im.load(), out.load()
    fr, fg, fb = GLASS_FLOOR
    for y in range(im.size[1]):
        for x in range(im.size[0]):
            r, g, b = sp[x, y]
            lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
            k = max(0.0, (0.42 - lum)) / 0.42 * 0.92
            nr = int(r + (fr - r) * k)
            ng = int(g + (fg - g) * k)
            nb = int(b + (fb - b) * k)
            a = int(255 * (0.86 + 0.14 * min(1.0, lum * 2.5)))
            op[x, y] = (nr, ng, nb, a)
    return out


def render(master, size):
    return master.resize((size, size), Image.LANCZOS)


def verify(master):
    """Alpha contract: transparent surround, no black body."""
    a = master.getchannel('A')
    hist = a.histogram()
    total = master.size[0] * master.size[1]
    transparent = hist[0] / total
    corners = [master.getpixel(p)[3] for p in
               [(0, 0), (master.size[0] - 1, 0),
                (0, master.size[1] - 1),
                (master.size[0] - 1, master.size[1] - 1)]]
    assert all(c == 0 for c in corners), corners
    assert 0.15 < transparent < 0.45, transparent
    # Glass body must not be near-black anywhere opaque-ish.
    px = master.load()
    dark = 0
    opaque = 0
    for y in range(0, master.size[1], 4):
        for x in range(0, master.size[0], 4):
            r, g, b, alpha = px[x, y]
            if alpha > 200:
                opaque += 1
                if r + g + b < 90:
                    dark += 1
    assert opaque and dark / opaque < 0.02, (dark, opaque)
    print(f'icon alpha ok: transparent={transparent:.1%} '
          f'near-black-opaque={dark}/{opaque}')


def main():
    src = Image.open(SOURCE).convert('RGB')
    x0, y0, x1, y1 = content_bbox(src)
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    side = max(x1 - x0, y1 - y0) * 1.015
    box = (round(cx - side / 2), round(cy - side / 2),
           round(cx + side / 2), round(cy + side / 2))
    crop = src.crop(box).resize((1024, 1024), Image.LANCZOS)
    glass = glassify(crop)
    glass.putalpha(ImageChops.multiply(
        glass.getchannel('A'), squircle_mask(1024)))
    # Transparent margin around the squircle (macOS-style):
    # glass occupies ~86% of the canvas, surround is alpha 0
    # with slate RGB underneath so resampling has no black
    # fringe.
    master = Image.new('RGBA', (1024, 1024),
                       GLASS_FLOOR + (0,))
    master.alpha_composite(glass.resize((880, 880),
                                        Image.LANCZOS), (72, 72))
    verify(master)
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
