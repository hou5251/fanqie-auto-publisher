#!/usr/bin/env python3
"""Generate the extension toolbar icons (PNG) with no third-party libraries."""
import math
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "icons")
os.makedirs(OUT, exist_ok=True)


def srgb(hexstr):
    h = hexstr.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def mix(a, b, t):
    return tuple(a[i] + (b[i] - a[i]) * t for i in range(3))


def rounded_rect(x, y, x0, y0, x1, y1, r):
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def ellipse(x, y, cx, cy, rx, ry, angle_deg):
    a = math.radians(angle_deg)
    dx, dy = x - cx, y - cy
    u = dx * math.cos(a) + dy * math.sin(a)
    v = -dx * math.sin(a) + dy * math.cos(a)
    return (u / rx) ** 2 + (v / ry) ** 2 <= 1.0


def sample(x, y, N):
    """Return RGBA (floats 0..1) for a point in icon coordinates [0,N)."""
    bg_top, bg_bot = srgb("#EE6146"), srgb("#C73720")
    cream, red, green = srgb("#FFF7ED"), srgb("#D8482D"), srgb("#34845F")
    r = 0.225 * N
    if not rounded_rect(x, y, 0, 0, N, N, r):
        return (0, 0, 0, 0)
    t = min(1.0, max(0.0, y / N))
    col = mix(bg_top, bg_bot, t)

    # soft page shadow
    if rounded_rect(x, y, 0.238 * N, 0.292 * N, 0.704 * N, 0.792 * N, 0.052 * N):
        col = mix(col, (0.35, 0.09, 0.05), 0.22)
    # main page
    if rounded_rect(x, y, 0.25 * N, 0.275 * N, 0.685 * N, 0.765 * N, 0.048 * N):
        col = cream
        # text lines
        for cy, x1 in ((0.405, 0.42), (0.515, 0.42), (0.625, 0.585)):
            if rounded_rect(x, y, 0.335 * N, (cy - 0.028) * N, x1 * N, (cy + 0.028) * N, 0.028 * N):
                col = red
        # small folded corner hint
        if x > 0.615 * N and y < 0.345 * N and (x - 0.615 * N) + (0.345 * N - y) < 0.065 * N:
            col = mix(cream, (0.86, 0.78, 0.68), 0.55)

    # leaf at top right
    if ellipse(x, y, 0.775 * N, 0.285 * N, 0.145 * N, 0.062 * N, -38):
        col = green
    if ellipse(x, y, 0.80 * N, 0.235 * N, 0.085 * N, 0.04 * N, -8):
        col = mix(green, (0.30, 0.62, 0.45), 0.35)
    # leaf stem / curve
    if ellipse(x, y, 0.742 * N, 0.335 * N, 0.03 * N, 0.085 * N, -28):
        col = mix(green, (0.12, 0.36, 0.25), 0.35)

    return (col[0] / 255.0, col[1] / 255.0, col[2] / 255.0, 1.0)


def render(N, S=4):
    W = N * S
    # premultiplied accumulation
    acc = [[0.0, 0.0, 0.0, 0.0] for _ in range(N * N)]
    for sy in range(W):
        y = (sy + 0.5) / S
        row_base = (sy // S) * N
        for sx in range(W):
            x = (sx + 0.5) / S
            r, g, b, a = sample(x, y, N)
            cell = acc[row_base + sx // S]
            cell[0] += r * a
            cell[1] += g * a
            cell[2] += b * a
            cell[3] += a
    n = S * S
    out = bytearray()
    for py in range(N):
        out.append(0)
        for px in range(N):
            pr, pg, pb, pa = acc[py * N + px]
            a = pa / n
            if a <= 1e-6:
                out.extend((0, 0, 0, 0))
            else:
                out.extend((
                    int(min(255, round(pr / pa * 255))),
                    int(min(255, round(pg / pa * 255))),
                    int(min(255, round(pb / pa * 255))),
                    int(min(255, round(a * 255))),
                ))
    return bytes(out)


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def write_png(path, N, raw):
    ihdr = struct.pack(">IIBBBBB", N, N, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def main():
    for n in (16, 32, 48, 128):
        raw = render(n)
        path = os.path.join(OUT, f"icon{n}.png")
        write_png(path, n, raw)
        print("wrote", path, os.path.getsize(path), "bytes")
    # larger marketing / README icon
    raw = render(256)
    path = os.path.join(OUT, "icon256.png")
    write_png(path, 256, raw)
    print("wrote", path, os.path.getsize(path), "bytes")


if __name__ == "__main__":
    main()
