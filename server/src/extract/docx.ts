import { decodeXml } from "./xml.ts";
import { unzip } from "./zip.ts";

// 只读 word/document.xml 里的正文文字，不管样式、图片、页眉页脚。
// 够让助手读懂销售上传的方案、纪要；排版细节不需要。

const DOCUMENT_XML = "word/document.xml";
/** 正文 XML 再大也就几十 MB，超过的多半是恶意构造的压缩包。 */
const MAX_DOCUMENT_XML_BYTES = 32 * 1024 * 1024;

// <w:t> 是文字；<w:tab/> 是制表符；<w:br/>、<w:cr/> 和段落结束都算换行。
const TOKEN = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/?>|<\/w:p>|<w:p\b[^>]*\/>/g;
// 段落属性和文字属性里也有 <w:tab>（制表位定义），先去掉，免得多出制表符。
const PROPERTIES = /<w:(pPr|rPr)\b[^>]*>[\s\S]*?<\/w:\1>/g;

export function docxText(buf: Buffer, maxChars: number): string {
  const entries = unzip(buf, { only: (name) => name === DOCUMENT_XML, maxEntryBytes: MAX_DOCUMENT_XML_BYTES });
  const xml = entries.get(DOCUMENT_XML);
  if (!xml) throw new Error("不是 Word 文档（缺少 word/document.xml）");
  return docxXmlText(xml.toString("utf8"), maxChars);
}

export function docxXmlText(xml: string, maxChars: number): string {
  const body = xml.replace(PROPERTIES, "");
  const parts: string[] = [];
  let length = 0;
  for (const match of body.matchAll(TOKEN)) {
    let piece: string;
    if (match[1] !== undefined) piece = decodeXml(match[1]);
    else if (match[2] === "tab") piece = "\t";
    else piece = "\n";
    parts.push(piece);
    length += piece.length;
    if (length > maxChars) break;
  }
  return tidyText(parts.join(""), maxChars);
}

/** 去掉行首行尾空白，连续空行最多留一行，再按字数截断。 */
export function tidyText(text: string, maxChars: number): string {
  const tidy = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return tidy.length > maxChars ? tidy.slice(0, maxChars) : tidy;
}
