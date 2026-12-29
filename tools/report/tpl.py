"""Word package parts (OOXML) for the thesis-style report. Standard library only."""

W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'

CONTENT_TYPES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>"""

ROOT_RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>"""

CORE = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>{title}</dc:title></cp:coreProperties>"""

SETTINGS = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings {W}><w:updateFields w:val="true"/><w:defaultTabStop w:val="420"/><w:characterSpacingControl w:val="compressPunctuation"/></w:settings>"""

FOOTER = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr {W}><w:p><w:pPr><w:jc w:val="center"/></w:pPr>
<w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r>
<w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>
<w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:fldChar w:fldCharType="separate"/></w:r>
<w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:t>1</w:t></w:r>
<w:r><w:rPr><w:sz w:val="18"/></w:rPr><w:fldChar w:fldCharType="end"/></w:r></w:p></w:ftr>"""


def _fonts(east, ascii_="Times New Roman"):
    return f'<w:rFonts w:ascii="{ascii_}" w:hAnsi="{ascii_}" w:eastAsia="{east}" w:cs="{ascii_}"/>'


def _style(sid, name, ppr, rpr, based="Normal", kind="paragraph", extra=""):
    return (f'<w:style w:type="{kind}" w:styleId="{sid}"><w:name w:val="{name}"/>'
            f'<w:basedOn w:val="{based}"/>{extra}<w:qFormat/><w:pPr>{ppr}</w:pPr><w:rPr>{rpr}</w:rPr></w:style>')


NO_INDENT = '<w:ind w:firstLineChars="0" w:firstLine="0"/>'


def styles_xml():
    s = [f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles {W}>',
         '<w:docDefaults><w:rPrDefault><w:rPr>' + _fonts("宋体") +
         '<w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>'
         '<w:pPrDefault><w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>',
         # 正文：宋体小四，1.5 倍行距，首行缩进 2 字符，两端对齐
         '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/>'
         '<w:pPr><w:spacing w:line="360" w:lineRule="auto"/><w:ind w:firstLineChars="200" w:firstLine="480"/><w:jc w:val="both"/></w:pPr>'
         '<w:rPr>' + _fonts("宋体") + '<w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style>',
         # 一级标题（章）：黑体三号居中，另起一页
         _style("Heading1", "heading 1",
                '<w:keepNext/><w:pageBreakBefore/><w:spacing w:before="480" w:after="360" w:line="360" w:lineRule="auto"/>'
                + NO_INDENT + '<w:jc w:val="center"/><w:outlineLvl w:val="0"/>',
                _fonts("黑体") + '<w:b/><w:sz w:val="32"/><w:szCs w:val="32"/>'),
         # 二级标题（节）：黑体四号
         _style("Heading2", "heading 2",
                '<w:keepNext/><w:spacing w:before="240" w:after="120" w:line="360" w:lineRule="auto"/>'
                + NO_INDENT + '<w:jc w:val="left"/><w:outlineLvl w:val="1"/>',
                _fonts("黑体") + '<w:b/><w:sz w:val="28"/><w:szCs w:val="28"/>'),
         # 三级标题：黑体小四
         _style("Heading3", "heading 3",
                '<w:keepNext/><w:spacing w:before="120" w:after="60" w:line="360" w:lineRule="auto"/>'
                + NO_INDENT + '<w:outlineLvl w:val="2"/>',
                _fonts("黑体") + '<w:b/><w:sz w:val="24"/><w:szCs w:val="24"/>'),
         # 封面题目：黑体二号居中
         _style("Title", "Title", '<w:spacing w:before="1800" w:after="600" w:line="440" w:lineRule="auto"/>' + NO_INDENT +
                '<w:jc w:val="center"/>', _fonts("黑体") + '<w:b/><w:sz w:val="44"/><w:szCs w:val="44"/>'),
         _style("CoverInfo", "Cover Info", '<w:spacing w:after="120"/>' + NO_INDENT + '<w:jc w:val="center"/>',
                _fonts("宋体") + '<w:sz w:val="28"/><w:szCs w:val="28"/>'),
         # 表格文字：宋体五号，单倍行距
         _style("TableText", "Table Text", '<w:spacing w:line="300" w:lineRule="auto"/>' + NO_INDENT + '<w:jc w:val="left"/>',
                _fonts("宋体") + '<w:sz w:val="21"/><w:szCs w:val="21"/>'),
         # 题注：宋体五号居中
         _style("Caption", "caption", '<w:spacing w:before="60" w:after="120"/>' + NO_INDENT + '<w:jc w:val="center"/>',
                _fonts("宋体") + '<w:sz w:val="21"/><w:szCs w:val="21"/>'),
         # 代码：等宽小五
         _style("CodeBlock", "Code Block", '<w:spacing w:line="260" w:lineRule="auto"/>' + NO_INDENT +
                '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>',
                _fonts("宋体", "Consolas") + '<w:sz w:val="18"/><w:szCs w:val="18"/>'),
         # 公式：居中
         _style("Formula", "Formula", '<w:spacing w:before="60" w:after="60"/>' + NO_INDENT + '<w:jc w:val="center"/>',
                _fonts("宋体", "Cambria Math") + '<w:i/>'),
         # 列表与参考文献：悬挂缩进
         _style("ListItem", "List Item", '<w:ind w:left="480" w:hanging="240" w:firstLineChars="0"/>', ''),
         _style("RefItem", "Reference", '<w:ind w:left="420" w:hanging="420" w:firstLineChars="0"/>',
                '<w:sz w:val="21"/><w:szCs w:val="21"/>'),
         _style("TOCHeading", "TOC Heading", '<w:spacing w:before="480" w:after="360"/>' + NO_INDENT + '<w:jc w:val="center"/>',
                _fonts("黑体") + '<w:b/><w:sz w:val="32"/><w:szCs w:val="32"/>'),
         ]
    for lvl, ind in ((1, 0), (2, 420), (3, 840)):
        s.append(_style(f"TOC{lvl}", f"toc {lvl}", f'<w:spacing w:line="360" w:lineRule="auto"/><w:ind w:left="{ind}" w:firstLineChars="0" w:firstLine="0"/>'
                        '<w:tabs><w:tab w:val="right" w:leader="dot" w:pos="8296"/></w:tabs>', ''))
    s.append('</w:styles>')
    return "".join(s)


def doc_rels(images):
    rows = ['<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
            '<Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>',
            '<Relationship Id="rIdFooter1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>']
    for rid, name in images:
        rows.append(f'<Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/{name}"/>')
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + "".join(rows) + "</Relationships>")


# A4，页边距上下 2.54 cm、左右 3.17 cm；首页（封面）不显示页码
SECT = ('<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter1"/><w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800" w:header="851" w:footer="992" w:gutter="0"/>'
        '<w:titlePg/><w:docGrid w:type="lines" w:linePitch="312"/></w:sectPr>')
