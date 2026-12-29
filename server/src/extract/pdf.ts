import { getDocumentProxy } from "unpdf";
import { tidyText } from "./docx.ts";

// 用 unpdf 自带的精简版 pdf.js 取文字，不渲染页面。
// 没有装 pdfjs-dist，所以没有 CMap 和标准字体文件：少数用预定义 CMap 编码的中文 PDF 可能取不出字，
// 这时按"读不出文字"报给销售，让他换成 docx 或 txt。

/** 页数再多就不是方案、纪要之类的材料了，只读前面这么多页。 */
const MAX_PAGES = 300;

export async function pdfText(buf: Buffer, maxChars: number): Promise<string> {
  // pdf.js 会接管传进去的内存，复制一份，不动调用方的 Buffer。
  const data = new Uint8Array(buf.byteLength);
  data.set(buf);
  const pdf = await getDocumentProxy(data, {
    verbosity: 0,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false,
    isOffscreenCanvasSupported: false,
  });
  try {
    const parts: string[] = [];
    let length = 0;
    const pages = Math.min(pdf.numPages, MAX_PAGES);
    for (let number = 1; number <= pages && length <= maxChars; number++) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (!("str" in item)) continue;
        const piece = item.hasEOL ? `${item.str}\n` : item.str;
        parts.push(piece);
        length += piece.length;
      }
      parts.push("\n\n");
      page.cleanup();
    }
    return tidyText(parts.join(""), maxChars);
  } finally {
    await pdf.loadingTask.destroy();
  }
}
