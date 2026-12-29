// 对话审计脱敏层（批 E）：写在磁盘/SQLite 之前，对事件树里的每一个字符串做掩盖。
// 与浏览器脱敏（agent/redact.ts）不同：这里不删内容——思考、助手正文、工具参数和结果
// 都完整保留，只是把密钥、手机号、证件号、银行卡号换成掩码；邮箱局部不掩（管理员要靠它认人）。
// 附件（intake/）和技能/案例等静态文件只留元数据（路径、大小、SHA-256、mtime），绝不存内容。

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 单个字符串的最长长度，超出截断（防一条超大工具结果撑爆审计文件）。 */
export const MAX_STRING_LEN = 64 * 1024;
/** 事件摘要（chat_audit_events.summary）限长。 */
export const SUMMARY_MAX = 160;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---- 字符串掩盖规则（先长后短，顺序不能乱：私钥 > Bearer > 常见 API Key 前缀 > key=value 对） ----

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_RE = /\b[Bb]earer\s+[A-Za-z0-9._~+/=-]{16,}/g;
const API_KEY_RE = /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|xoxb|xoxa|xoxp|AIza|AKIA|ASIA|SG|rq_|glpat-)[A-Za-z0-9_-]{12,}\b/g;
const KEY_VALUE_RE = /(password|passwd|pwd|密码|口令|密钥|api[_-]?key|apikey|secret|access[_-]?key|private[_-]?key|authorization|proxy-authorization|session[_-]?token|auth[_-]?token)(["']?[\s]*[:=][\s]*["']?)([^\s"',;:]+)/gi;
const PHONE_RE = /(?<!\d)(1[3-9]\d{9})(?!\d)/g;
/** 18 位证件号（含末位 X）：前 3 保留 + 中间 13 位掩码 + 后 2 位保留。 */
const ID_CARD_RE = /(?<!\d)(\d{3})\d{13}([0-9Xx])([0-9Xx])(?!\d)/g;
const BANK_RE = /(?<!\d)(\d{13,19})(?!\d)/g;
/** 带空格/连字符分组的卡号：4 位一组（前三组 4 位 + 尾组补足到 13~19 位）。 */
const BANK_GROUPED_RE = /\b(?:\d{4}[ -]?){3}\d{1,7}\b/g;

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function maskBankRun(match: string): string {
  const digits = match.replace(/[ -]/g, "");
  if (digits.length < 13 || digits.length > 19 || !luhnValid(digits)) return match;
  return `**** ${digits.slice(-4)}`;
}

/** 一个字符串的全部脱敏规则。邮箱局部不掩（见文件头说明）。 */
export function sanitizeString(value: string): string {
  let out = value;
  if (out.length > MAX_STRING_LEN) {
    const marker = `\n…[已截断，共 ${value.length} 字符]`;
    out = `${out.slice(0, Math.max(0, MAX_STRING_LEN - marker.length))}${marker}`;
  }
  return out
    .replace(PRIVATE_KEY_RE, "***PRIVATE_KEY***")
    .replace(BEARER_RE, "Bearer ***")
    .replace(API_KEY_RE, "***")
    .replace(KEY_VALUE_RE, "$1$2***")
    .replace(PHONE_RE, (_, digits: string) => `${digits.slice(0, 3)}****${digits.slice(7)}`)
    .replace(ID_CARD_RE, "$1***********$2$3")
    .replace(BANK_GROUPED_RE, (m) => (m.replace(/[ -]/g, "").length >= 13 ? maskBankRun(m) : m))
    .replace(BANK_RE, maskBankRun);
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** 一句话摘要：去 ANSI、压成一行、脱敏、限长。 */
export function sanitizeSummary(text: unknown): string {
  const raw = typeof text === "string" ? text : text === null || text === undefined ? "" : JSON.stringify(text);
  const line = (raw ?? "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item !== "") ?? "";
  const cleaned = line.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\s+/g, " ").trim();
  const masked = sanitizeString(cleaned);
  return masked.length > SUMMARY_MAX ? `${masked.slice(0, SUMMARY_MAX - 3)}...` : masked;
}

/** 一个需要脱敏的只读文件（静态技能/案例文件）的元数据。 */
export interface StaticFileMeta {
  path: string;
  sha256: string;
  size: number;
  mtime: number;
}

/** 取文件的元数据；读不到返回 null（例如文件已删）。 */
export function staticFileMeta(filePath: string): StaticFileMeta | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return { path: filePath, sha256: sha256Hex(fs.readFileSync(filePath)), size: stat.size, mtime: Math.floor(stat.mtimeMs) };
  } catch {
    return null;
  }
}

function isUnder(root: string, filePath: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return filePath.startsWith(prefix);
}

/**
 * 脱敏上下文：由 recorder 在会话过程中维护。
 * - toolCalls：toolCallId → 工具名/参数（tool_execution_start 时登记），
 *   用于识别「这次工具调用读的是哪个文件」，从而替换静态文件/附件的正文。
 * - cwd：相对路径的解析基准（用户工作目录）。
 * - staticRoots：技能/案例/话术等只读静态目录，读取结果只留元数据。
 * - intakeDirs：附件目录（workspace/intake），读取结果只留元数据。
 */
export interface SanitizeContext {
  toolCalls?: ReadonlyMap<string, { name: string; args: Record<string, unknown> }>;
  cwd?: string;
  staticRoots?: readonly string[];
  intakeDirs?: readonly string[];
}

function resolvePath(p: string, ctx: SanitizeContext): string {
  try {
    return path.normalize(path.isAbsolute(p) ? p : path.resolve(ctx.cwd ?? "", p));
  } catch {
    return p;
  }
}

interface FilePlaceholder {
  kind: "static" | "intake";
  /** 展示名（intake 是文件名，static 是相对路径）。 */
  name: string;
  sha256: string;
  size: number;
  mtime?: number;
}

/** 工具调用读的文件是否命中「只留元数据」规则；命中返回占位信息。 */
function redactableFileOf(call: { name: string; args: Record<string, unknown> } | undefined, ctx: SanitizeContext): FilePlaceholder | null {
  if (!call || call.name !== "read") return null;
  const rawPath = call.args.path;
  if (typeof rawPath !== "string" || !rawPath) return null;
  const abs = resolvePath(rawPath, ctx);
  for (const root of ctx.staticRoots ?? []) {
    if (!isUnder(root, abs)) continue;
    const meta = staticFileMeta(abs);
    if (!meta) return { kind: "static", name: abs, sha256: "", size: 0, mtime: undefined };
    return { kind: "static", name: path.relative(root, abs), sha256: meta.sha256, size: meta.size, mtime: meta.mtime };
  }
  for (const root of ctx.intakeDirs ?? []) {
    if (!isUnder(root, abs)) continue;
    const meta = staticFileMeta(abs);
    if (!meta) return { kind: "intake", name: path.basename(abs), sha256: "", size: 0 };
    return { kind: "intake", name: path.basename(abs), sha256: meta.sha256, size: meta.size };
  }
  return null;
}

function placeholderText(meta: FilePlaceholder): string {
  const hash = meta.sha256 ? `${meta.sha256.slice(0, 16)}…` : "";
  return `[已脱敏的${meta.kind === "intake" ? "附件" : "文件"}] ${meta.name}（${meta.size} 字节，SHA-256 ${hash}${meta.mtime ? `，修改于 ${new Date(meta.mtime).toISOString()}` : ""}，内容未记录）`;
}

/** 深度遍历并脱敏一棵事件树（字符串走 sanitizeString；图片块只留元数据）。 */
export function sanitizeTree(value: unknown, ctx: SanitizeContext = {}): unknown {
  if (typeof value === "string") return sanitizeString(value);
  if (!isRecord(value) && !Array.isArray(value)) return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeTree(item, ctx));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isRecord(item) && item.type === "image" && typeof item.data === "string" && item.data.length > 0) {
      // 图片（base64）只留元数据，绝不落盘。
      const buf = Buffer.from(item.data, "base64");
      out[key] = { type: "image", mimeType: item.mimeType, size: buf.length, sha256: sha256Hex(buf), dataRedacted: true };
      continue;
    }
    out[key] = sanitizeTree(item, ctx);
  }
  return out;
}

/** 一条消息（message_end 的 message 等）。toolResult 如果是在读静态/附件文件，正文换成占位。 */
export function sanitizeMessage(message: unknown, ctx: SanitizeContext = {}): unknown {
  if (!isRecord(message)) return message;
  if (message.role === "toolResult") {
    const call = ctx.toolCalls?.get(String(message.toolCallId ?? ""));
    const meta = redactableFileOf(call, ctx);
    if (meta) {
      const redacted: Record<string, unknown> = {
        kind: meta.kind === "intake" ? "attachment" : "static_file",
        name: meta.name,
        size: meta.size,
        sha256: meta.sha256,
        ...(meta.mtime !== undefined ? { mtime: meta.mtime } : {}),
      };
      return { ...message, content: [{ type: "text", text: placeholderText(meta) }], redactedFile: redacted, details: undefined };
    }
  }
  return sanitizeTree(message, ctx);
}

/** 一个会话事件（保存进审计文件的完整形状）。 */
export function sanitizeEvent(event: unknown, ctx: SanitizeContext = {}): unknown {
  if (isRecord(event) && event.type === "message_end" && isRecord(event.message)) {
    return { ...event, message: sanitizeMessage(event.message, ctx) };
  }
  return sanitizeTree(event, ctx);
}