"""Tiny SVG helpers for the report figures (standard library only)."""
from xml.sax.saxutils import escape

FONT = "PingFang SC, Hiragino Sans GB, STHeiti, sans-serif"
INK = "#1F2328"
MUTED = "#57606A"
LINE = "#8C959F"
PAL = {
    "blue": ("#E8F0FE", "#1A56DB"),
    "teal": ("#E6F6F4", "#0F766E"),
    "amber": ("#FEF3E2", "#B45309"),
    "violet": ("#F1ECFE", "#6D28D9"),
    "gray": ("#F3F4F6", "#6B7280"),
    "rose": ("#FDECEE", "#BE123C"),
    "white": ("#FFFFFF", "#8C959F"),
}


def text_width(s, size):
    return sum(size if ord(c) > 0x2E7F else size * 0.56 for c in s)


class Fig:
    def __init__(self, w, h):
        self.w, self.h, self.parts = w, h, []
        self.parts.append(
            '<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
            f'<path d="M0,0 L10,5 L0,10 z" fill="{LINE}"/></marker>'
            '<marker id="arrb" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
            '<path d="M0,0 L10,5 L0,10 z" fill="#1A56DB"/></marker></defs>')

    def text(self, x, y, s, size=18, color=INK, anchor="middle", weight="normal", italic=False):
        style = ' font-style="italic"' if italic else ""
        self.parts.append(f'<text x="{x}" y="{y}" font-family="{FONT}" font-size="{size}" fill="{color}" '
                          f'text-anchor="{anchor}" font-weight="{weight}"{style}>{escape(s)}</text>')

    def box(self, x, y, w, h, lines, tone="blue", size=18, bold_first=False, radius=10, dash=False, align="middle"):
        fill, stroke = PAL[tone]
        d = ' stroke-dasharray="7 5"' if dash else ""
        self.parts.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{radius}" fill="{fill}" stroke="{stroke}" stroke-width="2"{d}/>')
        if isinstance(lines, str):
            lines = [lines]
        gap = size * 1.45
        top = y + h / 2 - gap * (len(lines) - 1) / 2 + size * 0.36
        for i, line in enumerate(lines):
            sz = size if i == 0 or not bold_first else size - 3
            col = INK if i == 0 or not bold_first else MUTED
            tx = x + w / 2 if align == "middle" else x + 16
            self.text(tx, top + i * gap, line, sz, col, anchor=align if align == "middle" else "start",
                      weight="bold" if (bold_first and i == 0) else "normal")

    def band(self, x, y, w, h, label, tone="gray"):
        fill, stroke = PAL[tone]
        self.parts.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="14" fill="{fill}" stroke="{stroke}" stroke-width="1.5" opacity="0.9"/>')
        self.text(x + 18, y + 30, label, 19, stroke, anchor="start", weight="bold")

    def arrow(self, pts, color=LINE, width=2.2, dash=False, label=None, label_at=0.5, label_dy=-8, blue=False):
        d = " ".join(("M" if i == 0 else "L") + f"{px},{py}" for i, (px, py) in enumerate(pts))
        da = ' stroke-dasharray="7 5"' if dash else ""
        col = "#1A56DB" if blue else color
        m = "arrb" if blue else "arr"
        self.parts.append(f'<path d="{d}" fill="none" stroke="{col}" stroke-width="{width}"{da} marker-end="url(#{m})"/>')
        if label:
            (x1, y1), (x2, y2) = pts[0], pts[-1]
            self.text(x1 + (x2 - x1) * label_at, y1 + (y2 - y1) * label_at + label_dy, label, 15, MUTED)

    def line(self, x1, y1, x2, y2, color=LINE, dash=True, width=1.6):
        da = ' stroke-dasharray="8 6"' if dash else ""
        self.parts.append(f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{color}" stroke-width="{width}"{da}/>')

    def save(self, path):
        svg = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{self.w}" height="{self.h}" viewBox="0 0 {self.w} {self.h}">'
               f'<rect width="{self.w}" height="{self.h}" fill="#FFFFFF"/>' + "".join(self.parts) + "</svg>")
        with open(path, "w", encoding="utf-8") as f:
            f.write(svg)
