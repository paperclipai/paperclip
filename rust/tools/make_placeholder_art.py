#!/usr/bin/env python3
"""ADR-032: generates Clippy's placeholder artwork into rust/tools/rebrand-overrides/.

A plain geometric mark: rounded square, open ring (a "C") and a dot. No paperclip imagery.
The worktree variant uses another color, as the original's worktree favicons do.
Usage: make_placeholder_art.py <repo>
"""
import math
import os
import sys

from PIL import Image, ImageDraw

INDIGO = "#4F46E5"
AMBER = "#D97706"
GAP_DEG = 70  # opening of the ring, centred on the right


def ring_svg(color, size=64):
    r_out, stroke = 0.30 * size, 0.11 * size
    r = r_out - stroke / 2
    c = size / 2
    a0, a1 = math.radians(GAP_DEG / 2), math.radians(360 - GAP_DEG / 2)
    x0, y0 = c + r * math.cos(a0), c - r * math.sin(a0)
    x1, y1 = c + r * math.cos(a1), c - r * math.sin(a1)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}">'
        f'<rect width="{size}" height="{size}" rx="{0.22 * size:.1f}" fill="{color}"/>'
        f'<path d="M{x0:.2f} {y0:.2f} A{r:.2f} {r:.2f} 0 1 0 {x1:.2f} {y1:.2f}" fill="none" '
        f'stroke="#fff" stroke-width="{stroke:.2f}" stroke-linecap="round"/>'
        f'<circle cx="{c + 0.04 * size:.2f}" cy="{c:.2f}" r="{0.06 * size:.2f}" fill="#fff"/></svg>\n'
    )


def ring_png(color, size):
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(0.22 * s), fill=color)
    r_out, stroke = 0.30 * s, max(int(0.11 * s), 1)
    c = s / 2
    box = [c - r_out, c - r_out, c + r_out, c + r_out]
    d.arc(box, start=GAP_DEG / 2, end=360 - GAP_DEG / 2, fill="white", width=stroke)
    dot = 0.06 * s
    d.ellipse([c + 0.04 * s - dot, c - dot, c + 0.04 * s + dot, c + dot], fill="white")
    return img.resize((size, size), Image.LANCZOS)


def main():
    repo = sys.argv[1] if len(sys.argv) > 1 else "."
    pub = os.path.join(repo, "rust", "tools", "rebrand-overrides", "ui", "public")
    os.makedirs(pub, exist_ok=True)
    for prefix, color in (("", INDIGO), ("worktree-", AMBER)):
        with open(os.path.join(pub, f"{prefix}favicon.svg"), "w") as fh:
            fh.write(ring_svg(color))
        for n in (16, 32):
            ring_png(color, n).save(os.path.join(pub, f"{prefix}favicon-{n}x{n}.png"))
        ring_png(color, 256).save(os.path.join(pub, f"{prefix}favicon.ico"), sizes=[(16, 16), (32, 32), (48, 48)])
    ring_png(INDIGO, 180).save(os.path.join(pub, "apple-touch-icon.png"))
    for n in (192, 512):
        ring_png(INDIGO, n).save(os.path.join(pub, f"android-chrome-{n}x{n}.png"))
    # The "thinking" illustration: the ring alone, themable.
    with open(os.path.join(pub, "clippy-thinking.svg"), "w") as fh:
        fh.write(ring_svg(INDIGO).replace(f'fill="{INDIGO}"', 'fill="none"').replace('#fff', INDIGO))
    with open(os.path.join(pub, "announcement-preview.svg"), "w") as fh:
        fh.write(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630">'
            f'<rect width="1200" height="630" fill="{INDIGO}"/>'
            '<g transform="translate(420 235) scale(2.5)">'
            + ring_svg("#ffffff").split(">", 1)[1].replace("</svg>\n", "").replace('stroke="#fff"', f'stroke="{INDIGO}"').replace('fill="#fff"', f'fill="{INDIGO}"')
            + '</g><text x="610" y="345" font-family="Inter, system-ui, sans-serif" font-size="96" '
            'font-weight="600" fill="#fff">Clippy</text></svg>\n'
        )
    print("wrote", sorted(os.listdir(pub)))


if __name__ == "__main__":
    main()
