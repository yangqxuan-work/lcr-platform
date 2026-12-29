import fs from "node:fs";
import path from "node:path";
import {
  MAX_SKILL_BODY_BYTES,
  MAX_SKILL_DESCRIPTION,
  MAX_SKILL_PROMPT_BYTES,
  MAX_USER_SKILLS,
  SKILL_FILE_NAME,
  SKILL_NAME_PATTERN,
  type ExtensionErrorCode,
  type UpdateSkillRequest,
  type UpsertSkillRequest,
  type UserSkillDetail,
} from "@lcr/shared";

// 用户自定义技能的存储（ADR D5）：data/users/<id>/skills/<name>/SKILL.md。
// 这个目录单独放在用户目录下、不在模型文件工具的可读范围里（agent/ 里才有 auth.json 等
// 密钥），所以技能只由 buildPrompt 注入到会话提示词，不会让模型直接读文件。

export const SKILL_HEADER = "## 用户自定义技能";
/** 技能目录里的开关标记：文件存在就是停用。 */
const DISABLED_FILE = ".disabled";
/** 除了 \n 和 \t 之外的控制字符都不允许。 */
const FORBIDDEN_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export class SkillsError extends Error {
  readonly code: ExtensionErrorCode;
  constructor(code: ExtensionErrorCode, message: string) {
    super(message);
    this.name = "SkillsError";
    this.code = code;
  }
}

export function isValidSkillName(name: string): boolean {
  return typeof name === "string" && SKILL_NAME_PATTERN.test(name);
}

function charLength(value: string): number {
  return [...value].length;
}

function requireName(name: string): void {
  if (!isValidSkillName(name)) {
    throw new SkillsError("skill_invalid_name", "技能名只能由小写字母、数字和连字符组成，以字母或数字开头，最多 64 位");
  }
}

function requireDescription(value: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new SkillsError("skill_invalid_description", "请填写一句话说明（告诉助手什么时候用它）");
  }
  const description = value.trim();
  if (charLength(description) > MAX_SKILL_DESCRIPTION) {
    throw new SkillsError("skill_invalid_description", `说明最多 ${MAX_SKILL_DESCRIPTION} 字`);
  }
  if (FORBIDDEN_CHARS.test(description) || description.includes("\n")) {
    throw new SkillsError("skill_invalid_description", "说明要在一行里，不能有换行或控制字符");
  }
  return description;
}

function requireContent(value: string): string {
  const content = typeof value === "string" ? value.replace(/\r\n?/g, "\n") : "";
  if (!content.trim()) throw new SkillsError("skill_invalid_content", "请填写技能内容");
  if (FORBIDDEN_CHARS.test(content)) {
    throw new SkillsError("skill_invalid_content", "内容里除了换行和制表符外不能有控制字符");
  }
  if (Buffer.byteLength(content, "utf8") > MAX_SKILL_BODY_BYTES) {
    throw new SkillsError("skill_too_large", `内容超过 ${MAX_SKILL_BODY_BYTES / 1024}KB 上限，请精简后再保存`);
  }
  return content;
}

function writeFileAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 存盘格式：服务器生成 frontmatter，正文原样跟在后面。 */
export function buildSkillFile(name: string, description: string, content: string): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${content}`;
}

/** 解析 SKILL.md 正文里的 frontmatter；没有 frontmatter 就整篇当正文。 */
export function parseSkillText(raw: string): { name: string; description: string; content: string } {
  const match = raw.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  const meta: Record<string, string> = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim();
      let value = line.slice(colon + 1).trim();
      if (value.startsWith('"')) {
        try {
          value = JSON.parse(value);
        } catch {
          // 不是合法的 JSON 字符串就原样用。
        }
      }
      if (key === "name" || key === "description") meta[key] = value;
    }
  }
  const content = match ? raw.slice(match[0].length).replace(/^\r?\n/, "") : raw;
  return { name: meta.name ?? "", description: meta.description ?? "", content };
}

/** 从 SKILL.md 文件里读出 name / description 和正文；读不出来返回 undefined。 */
export function readSkillFile(file: string): { name: string; description: string; content: string; size: number } | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const parsed = parseSkillText(raw);
  return { ...parsed, size: Buffer.byteLength(raw, "utf8") };
}

export interface SkillsStore {
  dir: string;
  /** 全部技能（含正文，编辑时回填用），按名字排序；超预算没进提示词的标 truncated。 */
  list(): UserSkillDetail[];
  get(name: string): UserSkillDetail | undefined;
  create(input: UpsertSkillRequest): UserSkillDetail;
  update(name: string, input: UpdateSkillRequest): UserSkillDetail;
  setEnabled(name: string, enabled: boolean): UserSkillDetail;
  remove(name: string): void;
  /** 注入提示词的段落；included 为空时 text 是空串，skipped 是被预算跳过的技能名。 */
  buildPrompt(): { text: string; skipped: string[] };
  count(): number;
}

export function createSkillsStore(dir: string): SkillsStore {
  // 先校验名字再拼路径，并确认最终路径还落在目录里（正常到不了别处，纯防御）。
  const skillDir = (name: string): string => {
    requireName(name);
    const base = path.resolve(dir);
    const resolved = path.resolve(base, name);
    if (path.dirname(resolved) !== base) throw new SkillsError("skill_invalid_name", "技能名不正确");
    return resolved;
  };

  const listDirNames = (): string[] => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries.filter((entry) => entry.isDirectory() && isValidSkillName(entry.name)).map((entry) => entry.name).sort();
  };

  const enabledOf = (name: string): boolean => !fs.existsSync(path.join(skillDir(name), DISABLED_FILE));

  const detailOf = (name: string): UserSkillDetail | undefined => {
    const file = path.join(skillDir(name), SKILL_FILE_NAME);
    const parsed = readSkillFile(file);
    if (!parsed) return undefined;
    let mtime = 0;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      return undefined;
    }
    return {
      name,
      description: parsed.description || "（没写说明，不会生效，请编辑补上）",
      enabled: enabledOf(name),
      updatedAt: mtime,
      content: parsed.content,
      size: parsed.size,
    };
  };

  const list = (): UserSkillDetail[] => {
    const items = listDirNames().flatMap((name) => {
      const detail = detailOf(name);
      return detail ? [detail] : [];
    });
    const { skipped } = buildPrompt();
    const skippedSet = new Set(skipped);
    return items.map((item) => (item.enabled && skippedSet.has(item.name) ? { ...item, truncated: true } : item));
  };

  const get = (name: string): UserSkillDetail | undefined => (isValidSkillName(name) ? detailOf(name) : undefined);

  const count = (): number => listDirNames().length;

  const buildPrompt = (): { text: string; skipped: string[] } => {
    const header = `${SKILL_HEADER}\n\n以下是用户自己添加的技能，需要时按说明使用。\n\n`;
    const headerBytes = Buffer.byteLength(header, "utf8");
    let text = header;
    let bytes = headerBytes;
    const skipped: string[] = [];
    for (const name of listDirNames()) {
      const detail = detailOf(name);
      if (!detail || !detail.enabled) continue;
      const section = `### ${name}\n\n${detail.description}\n\n${detail.content}\n\n`;
      const sectionBytes = Buffer.byteLength(section, "utf8");
      if (bytes + sectionBytes > MAX_SKILL_PROMPT_BYTES) {
        // 超预算：整个技能跳过，由 list() 标 truncated 让页面提示。
        skipped.push(name);
        continue;
      }
      text += section;
      bytes += sectionBytes;
    }
    // 一个都没注入就没有必要说"以下是……"，模型看了反而困惑。
    return { text: bytes === headerBytes ? "" : text, skipped };
  };

  const create = (input: UpsertSkillRequest): UserSkillDetail => {
    requireName(input.name);
    const description = requireDescription(input.description);
    const content = requireContent(input.content);
    const dirName = skillDir(input.name);
    if (fs.existsSync(dirName)) throw new SkillsError("skill_exists", `技能「${input.name}」已存在，直接编辑即可`);
    if (count() >= MAX_USER_SKILLS) throw new SkillsError("too_many_skills", `最多 ${MAX_USER_SKILLS} 个技能，先删除不用的`);
    fs.mkdirSync(dirName, { recursive: true, mode: 0o700 });
    fs.chmodSync(dirName, 0o700);
    writeFileAtomic(path.join(dirName, SKILL_FILE_NAME), buildSkillFile(input.name, description, content));
    if (input.enabled === false) writeFileAtomic(path.join(dirName, DISABLED_FILE), "");
    const detail = detailOf(input.name);
    if (!detail) throw new SkillsError("skill_not_found", "技能写入失败，请重试");
    return detail;
  };

  const update = (name: string, input: UpdateSkillRequest): UserSkillDetail => {
    const description = requireDescription(input.description);
    const content = requireContent(input.content);
    const dirName = skillDir(name);
    if (!fs.existsSync(dirName)) throw new SkillsError("skill_not_found", `技能「${name}」不存在`);
    writeFileAtomic(path.join(dirName, SKILL_FILE_NAME), buildSkillFile(name, description, content));
    const detail = detailOf(name);
    if (!detail) throw new SkillsError("skill_not_found", "技能读取失败，请重试");
    return detail;
  };

  const setEnabled = (name: string, enabled: boolean): UserSkillDetail => {
    const current = get(name);
    if (!current) throw new SkillsError("skill_not_found", `技能「${name}」不存在`);
    const marker = path.join(skillDir(name), DISABLED_FILE);
    if (enabled) fs.rmSync(marker, { force: true });
    else writeFileAtomic(marker, "");
    return { ...current, enabled };
  };

  const remove = (name: string): void => {
    if (!get(name)) throw new SkillsError("skill_not_found", `技能「${name}」不存在`);
    fs.rmSync(skillDir(name), { recursive: true, force: true });
  };

  return { dir, list, get, create, update, setEnabled, remove, buildPrompt, count };
}