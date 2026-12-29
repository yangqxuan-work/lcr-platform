// `==关键句==` 高亮：把正文里的 ==...== 渲染成蓝紫色加粗（strong.hl，深色模式可读）。
// 纯函数部分不依赖 React，可被 node --test 直接测试（apps/web/test/markdown-highlight.test.ts）。
// remark 插件只处理 text 节点：code 节点（行内代码/代码块）的值不走 text，天然不受影响；
// 一个文本节点里的高亮最多 LCR_HIGHLIGHT_MAX 处，超过的去掉 == 按普通文字显示。

/** 一个正文块最多渲染几处高亮。 */
export const LCR_HIGHLIGHT_MAX = 3;

export interface HighlightPart {
  text: string;
  highlighted: boolean;
}

/** 把一段正文文本按 ==...== 切分：前 max 处标为高亮，之后再出现的去掉 == 按普通文字显示。 */
export function splitLCRHighlight(text: string, max = LCR_HIGHLIGHT_MAX): HighlightPart[] {
  const matches: { start: number; end: number; content: string }[] = [];
  const pattern = /==([^=\n\r]+?)==/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    matches.push({ start: match.index, end: match.index + match[0].length, content: match[1] });
  }
  if (matches.length === 0) return [{ text, highlighted: false }];

  const parts: HighlightPart[] = [];
  let cursor = 0;
  matches.forEach((item, index) => {
    if (item.start > cursor) parts.push({ text: text.slice(cursor, item.start), highlighted: false });
    // 超过上限的：只保留文字，== 被去掉。
    parts.push(index < max ? { text: item.content, highlighted: true } : { text: item.content, highlighted: false });
    cursor = item.end;
  });
  if (cursor < text.length) parts.push({ text: text.slice(cursor), highlighted: false });
  return parts;
}

/** mdast 节点的最小形状（不引 @types/mdast，避免额外依赖）。 */
interface MdastNode {
  type: string;
  value?: unknown;
  children?: MdastNode[] | null;
  data?: Record<string, unknown>;
}

/** remark 插件：把 text 里的 ==...== 拆成 text / strong.hl 兄弟节点。 */
export function remarkLCRHighlight() {
  return (tree: MdastNode): void => {
    walkTextChildren(tree);
  };
}

function walkTextChildren(node: MdastNode): void {
  const children = node.children;
  if (!Array.isArray(children)) return;
  const next: MdastNode[] = [];
  for (const child of children) {
    if (child?.type === "text" && typeof child.value === "string") {
      const parts = splitLCRHighlight(child.value);
      if (parts.length === 1 && !parts[0].highlighted) {
        next.push(child);
        continue;
      }
      for (const part of parts) {
        if (part.highlighted) {
          // data.hProperties 是 mdast-util-to-hast 的约定，输出 <strong class="hl">。
          next.push({
            type: "strong",
            data: { hProperties: { className: ["hl"] } },
            children: [{ type: "text", value: part.text }],
          });
        } else if (part.text) {
          next.push({ type: "text", value: part.text });
        }
      }
    } else {
      next.push(child);
      walkTextChildren(child);
    }
  }
  node.children = next;
}