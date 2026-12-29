// 把案例原文切成带编号的段落，供 erf_read_case 按需读取、按编号定位出处。
// 切法只看原文本身，同一份文本任何时候切出来的编号和区间都一样。

export interface Paragraph {
  /** 段落编号：裁判结果是 j1、j2…，案情是 f1、f2…。 */
  id: string;
  /** 在所属字段原文里的字符区间 [start, end)。 */
  start: number;
  end: number;
  text: string;
}

export const MAX_PARAGRAPH_CHARS = 300;
const SENTENCE_END = /[。！？；]/;

/** 先按换行切；超过 max 字的行再按句末标点攒成不超过约 max 字的段（单句更长就整句成段）。 */
export function splitParagraphs(text: string, prefix: "j" | "f", max = MAX_PARAGRAPH_CHARS): Paragraph[] {
  const spans: [number, number][] = [];
  let offset = 0;
  for (const raw of text.split("\n")) {
    const lead = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (body) {
      const base = offset + lead;
      if (body.length <= max) spans.push([base, base + body.length]);
      else {
        let start = 0;
        let cursor = 0;
        for (const ch of body) {
          cursor += ch.length;
          if (SENTENCE_END.test(ch) && cursor - start >= max / 2 && cursor - start <= max) {
            spans.push([base + start, base + cursor]);
            start = cursor;
          } else if (cursor - start > max && SENTENCE_END.test(ch)) {
            spans.push([base + start, base + cursor]);
            start = cursor;
          }
        }
        if (start < body.length) spans.push([base + start, base + body.length]);
      }
    }
    offset += raw.length + 1;
  }
  return spans.map(([start, end], index) => ({ id: `${prefix}${index + 1}`, start, end, text: text.slice(start, end) }));
}

/** 含这个字符位置的段落；没有返回 null。 */
export function paragraphAt(paragraphs: readonly Paragraph[], position: number): Paragraph | null {
  return paragraphs.find((paragraph) => position >= paragraph.start && position < paragraph.end) ?? null;
}
