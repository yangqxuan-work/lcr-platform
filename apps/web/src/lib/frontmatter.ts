// LCR\uFF1Api-web \u7528 js-yaml \u89E3\u6790\u3002\u672C\u9879\u76EE\u7684\u6848\u4F8B\u5361\u548C\u62A5\u544A\u90FD\u4E0D\u5199 YAML \u5934\uFF0C\u53EA\u9700\u8981\u8BA4\u51FA\u6700\u5E38\u89C1\u7684
// "\u952E: \u503C" \u548C "- \u5217\u8868\u9879" \u4E24\u79CD\u5199\u6CD5\uFF0C\u4E3A\u6B64\u4E0D\u503C\u5F97\u591A\u4E00\u4E2A\u4F9D\u8D56\uFF1B\u8BA4\u4E0D\u51FA\u7684\u5934\u4FE1\u606F\u4E0D\u663E\u793A\u5361\u7247\uFF0C\u6B63\u6587\u7167\u5E38\u663E\u793A\u3002
function unquote(value: string): string {
  const match = /^(["'])(.*)\1$/.exec(value);
  return match ? match[2] : value;
}

function parseYaml(yaml: string): Record<string, unknown> | null {
  const data: Record<string, unknown> = {};
  let listKey: string | null = null;
  for (const line of yaml.split(/\r\n|\n|\r/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const item = /^\s+-\s+(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
    if (item && listKey) {
      (data[listKey] as string[]).push(unquote(item[1].trim()));
      continue;
    }
    const pair = /^([^\s:#][^:]*):(?:\s+(.*))?$/.exec(line);
    if (!pair) return null;
    const key = pair[1].trim();
    const value = (pair[2] ?? "").trim();
    if (!value) {
      data[key] = [];
      listKey = key;
      continue;
    }
    listKey = null;
    const inlineList = /^\[(.*)\]$/.exec(value);
    data[key] = inlineList
      ? inlineList[1].split(",").map((part) => unquote(part.trim())).filter(Boolean)
      : unquote(value);
  }
  return data;
}

const FRONTMATTER_OPEN_RE = /^(?:\uFEFF)?---[ \t]*(?:\r\n|\n|\r)/;

export interface FrontmatterResult {
  data: Record<string, unknown> | null;
  rest: string;
}

interface FrontmatterBlock {
  yaml: string;
  rest: string;
}

function extractFrontmatter(markdown: string): FrontmatterBlock | null {
  const opening = FRONTMATTER_OPEN_RE.exec(markdown);
  if (!opening) return null;

  const closingPattern = /^---[ \t]*(?:(?:\r\n|\n|\r)|$)/gm;
  closingPattern.lastIndex = opening[0].length;
  const closing = closingPattern.exec(markdown);
  if (!closing) return null;

  const yaml = markdown
    .slice(opening[0].length, closing.index)
    .replace(/(?:\r\n|\n|\r)$/, "");

  return {
    yaml,
    rest: markdown.slice(closing.index + closing[0].length),
  };
}

export function parseFrontmatter(markdown: string): FrontmatterResult {
  const block = extractFrontmatter(markdown);
  if (!block) return { data: null, rest: markdown };

  try {
    const parsed = parseYaml(block.yaml);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { data: parsed as Record<string, unknown>, rest: block.rest };
    }
  } catch {
    // The remark plugin still hides a syntactically fenced malformed block.
  }

  return { data: null, rest: block.rest };
}

export function formatFrontmatterValue(value: unknown): string {
  return formatValue(value, new WeakSet<object>());
}

function formatValue(value: unknown, ancestors: WeakSet<object>): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);

  if (Array.isArray(value)) {
    if (ancestors.has(value)) return "[Circular]";
    ancestors.add(value);
    try {
      return value
        .map((item) => formatValue(item, ancestors))
        .filter(Boolean)
        .join(", ");
    } finally {
      ancestors.delete(value);
    }
  }

  if (typeof value === "object") {
    try {
      return JSON.stringify(value) ?? Object.prototype.toString.call(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  }

  return String(value);
}

export function getFrontmatterTitle(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}
