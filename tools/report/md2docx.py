"""Markdown (the report's subset) -> .docx, standard library only.

Usage: python3 md2docx.py <input.md> <output.docx> [--author 姓名] [--date 2026年11月]
"""
import os
import re
import struct
import sys
import zipfile
from xml.sax.saxutils import escape

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tpl  # noqa: E402

INLINE = re.compile(r"(\*\*.+?\*\*|`[^`]+`)")
EMU_PER_CM = 360000


def run(text, bold=False, mono=False, size=None):
    rpr = ""
    if bold:
        rpr += "<w:b/><w:bCs/>"
    if mono:
        rpr += '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>'
    if size:
        rpr += f'<w:sz w:val="{size}"/><w:szCs w:val="{size}"/>'
    rpr = f"<w:rPr>{rpr}</w:rPr>" if rpr else ""
    return f'<w:r>{rpr}<w:t xml:space="preserve">{escape(text)}</w:t></w:r>'


QUOTE = re.compile(r'"([^"\n]{1,80})"')


def runs(text, bold=False, size=None):
    text = QUOTE.sub(lambda m: "\u201c" + m.group(1) + "\u201d", text)
    out = []
    for part in INLINE.split(text):
        if not part:
            continue
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            out.append(run(part[2:-2], bold=True, size=size))
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            out.append(run(part[1:-1], mono=True, bold=bold, size=size))
        else:
            out.append(run(part, bold=bold, size=size))
    return "".join(out)


def para(text, style=None, bold=False, ppr_extra=""):
    ppr = (f'<w:pStyle w:val="{style}"/>' if style else "") + ppr_extra
    return f"<w:p><w:pPr>{ppr}</w:pPr>{runs(text, bold)}</w:p>"


def page_break():
    return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'


def toc():
    return ('<w:p><w:pPr><w:pStyle w:val="TOCHeading"/></w:pPr>' + run("目　录") + "</w:p>"
            '<w:p><w:r><w:fldChar w:fldCharType="begin" w:dirty="true"/></w:r>'
            '<w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r>'
            '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
            + run("（打开文件时选择“是”更新目录；或右键此处 → 更新域）") +
            '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>')


def table(rows):
    def cell(text, header):
        shade = '<w:shd w:val="clear" w:color="auto" w:fill="E7E6E6"/>' if header else ""
        jc = '<w:jc w:val="center"/>' if header else ""
        return (f'<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>{shade}<w:vAlign w:val="center"/></w:tcPr>'
                f'<w:p><w:pPr><w:pStyle w:val="TableText"/>{jc}</w:pPr>'
                f'{runs(text, bold=header, size=21)}</w:p></w:tc>')
    border = "".join(f'<w:{b} w:val="single" w:sz="6" w:space="0" w:color="000000"/>'
                     for b in ("top", "left", "bottom", "right", "insideH", "insideV"))
    body = []
    for i, r in enumerate(rows):
        hdr = '<w:trPr><w:tblHeader/></w:trPr>' if i == 0 else ""
        body.append(f"<w:tr>{hdr}" + "".join(cell(c, i == 0) for c in r) + "</w:tr>")
    return (f'<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:jc w:val="center"/><w:tblBorders>{border}</w:tblBorders>'
            '<w:tblLayout w:type="autofit"/><w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar>'
            f'</w:tblPr>{"".join(body)}</w:tbl><w:p><w:pPr><w:pStyle w:val="TableText"/></w:pPr></w:p>')


def png_size(path):
    with open(path, "rb") as f:
        head = f.read(24)
    return struct.unpack(">II", head[16:24])


def image(rid, idx, path, width_cm=14.5):
    w, h = png_size(path)
    cx = int(width_cm * EMU_PER_CM)
    cy = int(cx * h / w)
    return ('<w:p><w:pPr><w:jc w:val="center"/><w:ind w:firstLineChars="0" w:firstLine="0"/></w:pPr><w:r><w:drawing>'
            f'<wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="{cx}" cy="{cy}"/>'
            f'<wp:docPr id="{idx}" name="图{idx}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
            '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
            f'<pic:nvPicPr><pic:cNvPr id="{idx}" name="图{idx}"/><pic:cNvPicPr/></pic:nvPicPr>'
            f'<pic:blipFill><a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
            f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
            '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>')


def is_formula(line):
    return ("=" in line and len(line) < 110 and "。" not in line and "，证据为" not in line
            and re.match(r"^[A-Za-z(]", line) is not None)


def strip_num(text):
    return re.sub(r"^\d+(\.\d+)*\s+", "", text).strip()


def convert(md_path, out_path, author="", date=""):
    lines = open(md_path, encoding="utf-8").read().splitlines()
    base = os.path.dirname(os.path.abspath(md_path))
    body, images = [], []
    chapter, tables_in_ch, last_h2, in_refs = "", 0, "", False
    toc_pending = False
    i = 0
    while i < len(lines):
        line = lines[i].rstrip()
        s = line.strip()
        if not s or s.startswith("<!--"):
            i += 1
            continue
        if s.startswith("# "):
            title = s[2:].strip()
            body.append(para(title, "Title"))
            for label, value in (("学　　院", ""), ("专　　业", ""), ("学生姓名", author), ("学　　号", ""), ("指导教师", ""), ("完成日期", date)):
                # 有值时用下划线样式衬齐，和空白栏同宽，封面各行对齐
                filled = f"{value}{'　' * max(0, 12 - len(value))}" if value else "＿" * 12
                body.append(para(f"{label}：{filled}", "CoverInfo"))
            body.append(page_break())
            toc_pending = True
            i += 1
            continue
        if s.startswith("## "):
            text = s[3:].strip()
            m = re.match(r"^(\d+)\s", text)
            a = re.match(r"^附录\s*([A-Z])", text)
            chapter = m.group(1) if m else (a.group(1) if a else "")
            tables_in_ch, last_h2 = 0, ""
            in_refs = text.startswith("参考文献")
            # 顺序：封面 → 摘要 → 目录 → 正文。第一章之前插入目录。
            if toc_pending and m:
                body.append(page_break())
                body.append(toc())
                toc_pending = False
            if text in ("摘要", "参考文献"):
                text = "摘　要" if text == "摘要" else text
            body.append(para(text, "Heading1"))
            i += 1
            continue
        if s.startswith("### "):
            last_h2 = s[4:].strip()
            body.append(para(last_h2, "Heading2"))
            i += 1
            continue
        if s.startswith("#### "):
            body.append(para(s[5:].strip(), "Heading3"))
            i += 1
            continue
        if s.startswith("```"):
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                body.append(f'<w:p><w:pPr><w:pStyle w:val="CodeBlock"/></w:pPr>{run(lines[i])}</w:p>')
                i += 1
            body.append('<w:p><w:pPr><w:pStyle w:val="TableText"/></w:pPr></w:p>')
            i += 1
            continue
        img = re.match(r"^!\[(.*?)\]\((.*?)\)", s)
        if img:
            path = os.path.join(base, img.group(2))
            if os.path.exists(path) and path.lower().endswith(".png"):
                rid, name = f"rIdImg{len(images) + 1}", f"image{len(images) + 1}.png"
                images.append((rid, name, path))
                body.append(image(rid, len(images), path))
            body.append(para(img.group(1), "Caption"))
            i += 1
            continue
        if s.startswith("|"):
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                if not all(re.fullmatch(r":?-{3,}:?", c) for c in cells):
                    rows.append(cells)
                i += 1
            tables_in_ch += 1
            label = f"表 {chapter}-{tables_in_ch}" if chapter else f"表 {tables_in_ch}"
            body.append(para(f"{label}　{strip_num(last_h2)}" if last_h2 else label, "Caption"))
            body.append(table(rows))
            continue
        bullet = re.match(r"^[-*]\s+(.*)", s)
        number = re.match(r"^(\d+)\.\s+(.*)", s)
        if in_refs and number:
            body.append(para(f"[{number.group(1)}] {number.group(2)}", "RefItem"))
        elif bullet:
            body.append(para("• " + bullet.group(1), "ListItem"))
        elif number:
            body.append(para(f"{number.group(1)}. {number.group(2)}", "ListItem"))
        elif is_formula(s):
            body.append(para(s, "Formula"))
        elif s.startswith("注："):
            body.append(para(s, "Caption"))
        else:
            body.append(para(s))
        i += 1

    doc = (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document {tpl.W}><w:body>'
           + "".join(body) + tpl.SECT + "</w:body></w:document>")
    title = next((l[2:].strip() for l in lines if l.startswith("# ")), "报告")
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", tpl.CONTENT_TYPES)
        z.writestr("_rels/.rels", tpl.ROOT_RELS)
        z.writestr("docProps/core.xml", tpl.CORE.format(title=escape(title)))
        z.writestr("word/document.xml", doc)
        z.writestr("word/styles.xml", tpl.styles_xml())
        z.writestr("word/settings.xml", tpl.SETTINGS)
        z.writestr("word/footer1.xml", tpl.FOOTER)
        z.writestr("word/_rels/document.xml.rels", tpl.doc_rels([(r, n) for r, n, _ in images]))
        for _, name, path in images:
            z.write(path, f"word/media/{name}")
    return len(body), len(images)


if __name__ == "__main__":
    args = sys.argv[1:]
    opt = lambda k: args[args.index(k) + 1] if k in args else ""
    print(convert(args[0], args[1], author=opt("--author"), date=opt("--date")))
