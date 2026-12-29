#!/usr/bin/env python3
"""Generates the app mark: the Tamil letter அ.

Produces two assets from one source of truth:

  desktop/icon.png             512x512 rounded square, for the installer/taskbar
  vscode-extension/media/icon.svg   monochrome outline, for the activity bar

The SVG embeds the glyph as a **path**, not as <text>. A <text> element would
render only on machines that happen to have a Tamil font installed, and VS Code
activity-bar icons are re-coloured by theme — a path handles both. The outline
is extracted from the system font with fontTools, so it is real vector data
rather than a traced bitmap.

Run:
  docker run --rm -v "$PWD:/work" -v "C:/Windows/Fonts:/fonts:ro" \
    python:3.12-slim sh -c "pip install -q fonttools pillow && python /work/make_logo.py"
"""
import os
import sys

GLYPH = "அ"
OUT_PNG = "/work/desktop/icon.png"
OUT_SVG = "/work/vscode-extension/media/icon.svg"

# Windows ships Nirmala UI with full Tamil coverage; Latha is the older fallback.
FONT_CANDIDATES = [
    "/fonts/Nirmala.ttc",
    "/fonts/Nirmala.ttf",
    "/fonts/NirmalaB.ttc",
    "/fonts/Latha.ttf",
    "/fonts/latha.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansTamil-Regular.ttf",
]

ACCENT = (217, 119, 87)


def find_font() -> str:
    for p in FONT_CANDIDATES:
        if os.path.exists(p):
            return p
    raise SystemExit(f"no Tamil-capable font found in {FONT_CANDIDATES}")


# ─── SVG: glyph outline as a path ───────────────────────────────────────────

def build_svg(font_path: str) -> str:
    from fontTools.pens.svgPathPen import SVGPathPen
    from fontTools.ttLib import TTFont

    font = TTFont(font_path, fontNumber=0)
    cmap = font.getBestCmap()
    gname = cmap.get(ord(GLYPH))
    if not gname:
        raise SystemExit(f"font {font_path} has no glyph for {GLYPH!r}")

    glyphset = font.getGlyphSet()
    pen = SVGPathPen(glyphset)
    glyphset[gname].draw(pen)
    d = pen.getCommands()

    upem = font["head"].unitsPerEm
    xmin, ymin, xmax, ymax = font["head"].xMin, font["head"].yMin, font["head"].xMax, font["head"].yMax

    # Fit the glyph's own bounds into a 24x24 box with a small margin, then
    # flip Y because font space grows upward and SVG space grows downward.
    g = font["glyf"][gname] if "glyf" in font else None
    if g is not None and g.numberOfContours != 0:
        xmin, ymin, xmax, ymax = g.xMin, g.yMin, g.xMax, g.yMax

    w = xmax - xmin
    h = ymax - ymin
    box = 24.0
    margin = 2.5
    scale = (box - 2 * margin) / max(w, h)
    tx = margin + (box - 2 * margin - w * scale) / 2 - xmin * scale
    ty = margin + (box - 2 * margin - h * scale) / 2 + ymax * scale

    font.close()

    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" '
        'fill="currentColor">\n'
        f'  <g transform="translate({tx:.3f} {ty:.3f}) scale({scale:.6f} -{scale:.6f})">\n'
        f'    <path d="{d}"/>\n'
        "  </g>\n"
        "</svg>\n"
    )


# ─── PNG: glyph on the accent rounded square ────────────────────────────────

def build_png(font_path: str, size: int = 512) -> None:
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle(
        [0, 0, size - 1, size - 1], radius=int(size * 0.22), fill=ACCENT + (255,)
    )

    # Binary-search a point size that fills ~62% of the tile, so the mark reads
    # at 16px in a taskbar as well as at 512.
    target = size * 0.62
    lo, hi, best = 10, size, None
    while lo <= hi:
        mid = (lo + hi) // 2
        f = ImageFont.truetype(font_path, mid)
        box = draw.textbbox((0, 0), GLYPH, font=f)
        gh = box[3] - box[1]
        if gh <= target:
            best = (mid, box)
            lo = mid + 1
        else:
            hi = mid - 1

    pt, box = best
    f = ImageFont.truetype(font_path, pt)
    gw, gh = box[2] - box[0], box[3] - box[1]
    draw.text(
        ((size - gw) / 2 - box[0], (size - gh) / 2 - box[1]),
        GLYPH,
        font=f,
        fill=(255, 255, 255, 255),
    )
    img.save(OUT_PNG)


def main() -> int:
    font_path = find_font()
    print(f"font: {font_path}")

    svg = build_svg(font_path)
    with open(OUT_SVG, "w", encoding="utf-8") as fh:
        fh.write(svg)
    print(f"wrote {OUT_SVG} ({len(svg)} bytes)")

    build_png(font_path)
    print(f"wrote {OUT_PNG} ({os.path.getsize(OUT_PNG) / 1024:.1f} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
