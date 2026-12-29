"""Render SVGs with macOS Quick Look and crop the square thumbnail to the figure's aspect ratio.
Usage: python3 -I render.py <dir> ; writes <name>.png next to each <name>.svg. Standard library only."""
import os
import re
import struct
import subprocess
import sys
import tempfile
import zlib

SIZE = 2400


def read_png(path):
    data = open(path, "rb").read()
    pos, w, h, ct, idat = 8, 0, 0, 0, b""
    while pos < len(data):
        n = struct.unpack(">I", data[pos:pos + 4])[0]
        kind = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + n]
        if kind == b"IHDR":
            w, h, depth, ct = struct.unpack(">IIBB", body[:10])
            assert depth == 8 and ct in (2, 6), (depth, ct)
        elif kind == b"IDAT":
            idat += body
        pos += 12 + n
    bpp = 4 if ct == 6 else 3
    raw = zlib.decompress(idat)
    stride = w * bpp
    rows, prev = [], bytearray(stride)
    for y in range(h):
        f = raw[y * (stride + 1)]
        line = bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = line[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if f == 1:
                line[i] = (line[i] + a) & 255
            elif f == 2:
                line[i] = (line[i] + b) & 255
            elif f == 3:
                line[i] = (line[i] + ((a + b) >> 1)) & 255
            elif f == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append(bytes(line))
        prev = line
    return w, h, ct, rows


def write_png(path, w, h, ct, rows):
    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + r for r in rows)
    out = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, ct, 0, 0, 0))
    out += chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
    open(path, "wb").write(out)


def render(svg_path):
    txt = open(svg_path, encoding="utf-8").read()
    vw, vh = map(float, re.search(r'viewBox="0 0 ([\d.]+) ([\d.]+)"', txt).groups())
    # Quick Look 按短边缩放并裁掉长边，所以先把画布补成正方形（内容在左上角），渲染后再裁回原比例。
    side = max(vw, vh)
    square = re.sub(r'<svg [^>]*>', f'<svg xmlns="http://www.w3.org/2000/svg" width="{side}" height="{side}" viewBox="0 0 {side} {side}">'
                    f'<rect width="{side}" height="{side}" fill="#FFFFFF"/>', txt, count=1)
    with tempfile.TemporaryDirectory() as tmp:
        sq = os.path.join(tmp, os.path.basename(svg_path))
        open(sq, "w", encoding="utf-8").write(square)
        subprocess.run(["qlmanage", "-t", "-s", str(SIZE), "-o", tmp, sq], check=True, capture_output=True)
        w, h, ct, rows = read_png(sq + ".png")
    scale = w / side
    cw, ch = int(round(vw * scale)), int(round(vh * scale))
    bpp = 4 if ct == 6 else 3
    rows = [r[:cw * bpp] for r in rows[:ch]]
    out = svg_path[:-4] + ".png"
    write_png(out, cw, ch, ct, rows)
    return out, cw, ch


if __name__ == "__main__":
    d = sys.argv[1]
    for name in sorted(os.listdir(d)):
        if name.startswith("fig-") and name.endswith(".svg"):
            print(render(os.path.join(d, name)))
