"""Generates icon.png with no image library — pure zlib + struct.

Draws the same glyph as the VS Code extension's SVG (a search lens with a
crosshair) on the accent-coloured rounded square, so the desktop app, the
editor sidebar and the web favicon read as one product.

Run:  docker compose exec worker python /work/desktop/make_icon.py
"""
import math
import struct
import zlib

SIZE = 512
ACCENT = (217, 119, 87)
WHITE = (255, 255, 255)
RADIUS = int(SIZE * 0.22)          # rounded-square corner radius

# Glyph geometry, in fractions of the canvas.
CX, CY = SIZE * 0.44, SIZE * 0.44
LENS_R = SIZE * 0.20
STROKE = SIZE * 0.055
CROSS = SIZE * 0.105


def inside_rounded_square(x: float, y: float) -> bool:
    if RADIUS <= x <= SIZE - RADIUS or RADIUS <= y <= SIZE - RADIUS:
        return 0 <= x < SIZE and 0 <= y < SIZE
    cx = RADIUS if x < RADIUS else SIZE - RADIUS
    cy = RADIUS if y < RADIUS else SIZE - RADIUS
    return math.hypot(x - cx, y - cy) <= RADIUS


def coverage(x: float, y: float) -> float:
    """Anti-aliased alpha for the white glyph at this pixel."""
    # Lens ring
    d = abs(math.hypot(x - CX, y - CY) - LENS_R)
    ring = max(0.0, 1.0 - max(0.0, d - STROKE / 2) / 1.5)

    # Handle: a thick segment running down-right from the lens edge.
    hx0 = CX + LENS_R * 0.72
    hy0 = CY + LENS_R * 0.72
    hx1 = CX + LENS_R * 1.62
    hy1 = CY + LENS_R * 1.62
    vx, vy = hx1 - hx0, hy1 - hy0
    t = max(0.0, min(1.0, ((x - hx0) * vx + (y - hy0) * vy) / (vx * vx + vy * vy)))
    hd = math.hypot(x - (hx0 + t * vx), y - (hy0 + t * vy))
    handle = max(0.0, 1.0 - max(0.0, hd - STROKE / 2) / 1.5)

    # Crosshair inside the lens
    hbar = (
        max(0.0, 1.0 - max(0.0, abs(y - CY) - STROKE / 2) / 1.5)
        if abs(x - CX) <= CROSS
        else 0.0
    )
    vbar = (
        max(0.0, 1.0 - max(0.0, abs(x - CX) - STROKE / 2) / 1.5)
        if abs(y - CY) <= CROSS
        else 0.0
    )

    return min(1.0, max(ring, handle, hbar, vbar))


def build() -> bytes:
    rows = bytearray()
    for y in range(SIZE):
        rows.append(0)  # PNG filter type 0 per scanline
        for x in range(SIZE):
            px, py = x + 0.5, y + 0.5
            if not inside_rounded_square(px, py):
                rows.extend((0, 0, 0, 0))
                continue
            a = coverage(px, py)
            r = round(ACCENT[0] + (WHITE[0] - ACCENT[0]) * a)
            g = round(ACCENT[1] + (WHITE[1] - ACCENT[1]) * a)
            b = round(ACCENT[2] + (WHITE[2] - ACCENT[2]) * a)
            rows.extend((r, g, b, 255))
    return bytes(rows)


def chunk(tag: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def main(path: str = "/work/desktop/icon.png") -> None:
    ihdr = struct.pack(">IIBBBBB", SIZE, SIZE, 8, 6, 0, 0, 0)  # 8-bit RGBA
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(build(), 9))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as fh:
        fh.write(png)
    print(f"wrote {path} ({len(png) / 1024:.1f} KB, {SIZE}x{SIZE})")


if __name__ == "__main__":
    main()
