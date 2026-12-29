import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ATTACHMENT_EXTENSIONS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, type AuthErrorCode, type UploadedFile } from "@lcr/shared";
import type { Database } from "../db.ts";
import { AuthFailure, sendError } from "../auth/routes.ts";
import { audit } from "../auth/store.ts";
import { decodeTextFile, ExtractError, extractDocumentText } from "../extract/text.ts";
import { allowSameOriginFrame } from "../http/frame.ts";
import { PathDenied, PathGuard, realpathLoose } from "./path-guard.ts";
import type { AgentRegistry } from "./registry.ts";
import type { UserDirs } from "./user-dirs.ts";

// 文件接口：看报告、附件，下载，监听文件变化，上传附件。
// 改编自 pi-web 0.12.2 的 app/api/files/[...path]/route.ts（MIT，见 apps/web/LICENSE.pi-web）。
//
// 页面只用虚拟路径（见 apps/web/src/lib/workspace.ts）：
//   /workspace/...  当前用户的工作目录
// 助手调用工具时用的是服务器上的真实路径，这类路径只放行当前用户工作目录里的单个文件，不能列目录。
// 技能目录对浏览器一律返回不存在，技能资料只给助手读。
// 返回内容里不出现服务器上的真实路径。

export interface FileRouteDeps {
  db: Database;
  registry: AgentRegistry;
}

/** 文本文件在页面里最多打开这么大（和报告接口一致）。 */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DOCX_PREVIEW_BYTES = 10 * 1024 * 1024;
const MAX_WATCHERS_PER_USER = 32;
const WATCH_HEARTBEAT_MS = 30_000;
const WATCH_DEBOUNCE_MS = 150;
/** 上传请求体上限：附件本身加上 multipart 的分隔和头。反馈接口也用它。 */
export const UPLOAD_BODY_LIMIT = MAX_ATTACHMENTS * MAX_ATTACHMENT_BYTES + 1024 * 1024;
const MAX_NAME_BYTES = 180;

const EXT_TO_LANGUAGE: Record<string, string> = {
  md: "markdown", markdown: "markdown", txt: "text", log: "text", csv: "csv", tsv: "text",
  json: "json", jsonl: "json", yaml: "yaml", yml: "yaml", toml: "toml", xml: "xml", html: "html", htm: "html",
  css: "css", js: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", tsx: "tsx", jsx: "jsx",
  py: "python", sh: "bash", sql: "sql", pdf: "pdf", docx: "word",
};

const IMAGE_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp",
};
const AUDIO_MIME: Record<string, string> = {
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", flac: "audio/flac",
};
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function extOf(name: string): string {
  return path.extname(name).slice(1).toLowerCase();
}

function languageOf(name: string): string {
  return EXT_TO_LANGUAGE[extOf(name)] ?? "text";
}

function binaryMimeOf(name: string): string | undefined {
  const ext = extOf(name);
  if (ext === "pdf") return "application/pdf";
  return IMAGE_MIME[ext] ?? AUDIO_MIME[ext];
}

function previewKindOf(name: string): "pdf" | "docx" | undefined {
  const ext = extOf(name);
  return ext === "pdf" || ext === "docx" ? ext : undefined;
}

function isInside(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

function fail(status: number, code: AuthErrorCode, message?: string): AuthFailure {
  return new AuthFailure(status, code, undefined, message ? { message } : undefined);
}

/** 请求里的路径解析出来的结果。virtual 是给页面看的路径；real 是服务器上的真实路径，只在服务器内部用。 */
interface ResolvedPath {
  virtual: string;
  real: string;
  /** 能不能列目录、能不能上传：只有虚拟根目录下可以。 */
  virtualRoot: "workspace" | null;
}

/** 技能目录（检索规程等）只给助手读，对浏览器一律当作不存在。 */
async function isSealed(real: string, sealedDirs: string[]): Promise<boolean> {
  for (const dir of sealedDirs) {
    const root = await realpathLoose(dir).catch(() => path.resolve(dir));
    if (isInside(real, root)) return true;
  }
  return false;
}

/** /api/files/ 后面那段（Fastify 已经做过百分号解码）解析成真实路径，并检查能不能访问。 */
async function resolvePath(raw: string, dirs: UserDirs, skillDir: string): Promise<ResolvedPath> {
  if (raw.includes("\0") || raw.includes("\\")) throw fail(400, "bad_request");
  const segments = raw.split("/").filter(Boolean);
  const [head, ...rest] = segments;
  try {
    if (head === "workspace") {
      // 虚拟路径下不许 . 开头的段：挡住 ..，也不让看隐藏文件。
      if (rest.some((segment) => segment.startsWith("."))) throw new PathDenied();
      const realRoot = await fs.promises.realpath(dirs.workspaceDir);
      const real = await realpathLoose(path.join(realRoot, ...rest));
      if (!isInside(real, realRoot)) throw new PathDenied();
      return { virtual: ["", head, ...rest].join("/"), real, virtualRoot: head };
    }
    if (segments.some((segment) => segment === "." || segment === "..")) throw new PathDenied();
    const absolute = `/${segments.join("/")}`;
    if (await isSealed(await realpathLoose(absolute), [skillDir])) throw fail(404, "file_not_found");
    const guard = new PathGuard({ read: [dirs.workspaceDir], write: [] });
    return { virtual: absolute, real: await guard.checkRead(absolute), virtualRoot: null };
  } catch (error) {
    if (error instanceof PathDenied) throw fail(403, "path_not_allowed");
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw fail(404, "file_not_found");
    throw error;
  }
}

/** 只认普通文件；不存在或是目录都报不存在。 */
async function statFile(real: string): Promise<fs.Stats> {
  const stat = await fs.promises.stat(real).catch(() => null);
  if (!stat?.isFile()) throw fail(404, "file_not_found");
  return stat;
}

/** 下载和预览共用的 Content-Disposition：非 ASCII、引号、反斜杠、分号和换行都换成下划线。 */
export function contentDisposition(kind: "inline" | "attachment", name: string): string {
  const fallback = name.replace(/[^\x20-\x7E]|["\\;\r\n]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** 原样发文件内容，支持 Range（pdf 预览和音频拖动进度要用）。 */
function streamFile(request: FastifyRequest, reply: FastifyReply, real: string, stat: fs.Stats, mime: string) {
  reply.header("content-type", mime);
  reply.header("accept-ranges", "bytes");
  reply.header("cache-control", "no-cache");
  if (mime === "image/svg+xml") reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  const range = request.headers.range;
  const match = typeof range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (match && (match[1] || match[2])) {
    let start: number;
    let end: number;
    if (!match[1]) {
      start = Math.max(0, stat.size - Number(match[2]));
      end = stat.size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    }
    if (start >= stat.size || start > end) {
      reply.header("content-range", `bytes */${stat.size}`);
      return reply.code(416).send();
    }
    reply.header("content-range", `bytes ${start}-${end}/${stat.size}`);
    reply.header("content-length", String(end - start + 1));
    return reply.code(206).send(fs.createReadStream(real, { start, end }));
  }
  reply.header("content-length", String(stat.size));
  return reply.send(fs.createReadStream(real));
}
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** docx 预览：只显示正文文字，按段落排成"一页纸"的样子。样式改编自 pi-web 的 wrapDocxPreviewHtml。 */
function docxPreviewHtml(text: string, fileName: string): string {
  // 取出来的文字每行是一个段落（或段内换行），空行是 Word 里的空段落。
  const paragraphs = text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("\n");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; }
  html, body { margin: 0; min-height: 100%; background: #eef1f5; color: #171717; }
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif; padding: 28px; }
  main { box-sizing: border-box; max-width: 840px; min-height: calc(100vh - 56px); margin: 0 auto; padding: 56px 64px;
    background: #fff; box-shadow: 0 8px 28px rgba(15, 23, 42, 0.14); }
  .file-title { margin: 0 0 28px; padding-bottom: 10px; border-bottom: 1px solid #e5e7eb; color: #6b7280;
    font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-word; }
  .note { margin: 0 0 20px; color: #9ca3af; font-size: 12px; }
  p { margin: 0.65em 0; line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere; }
  @media (max-width: 720px) { body { padding: 0; background: #fff; } main { min-height: 100vh; padding: 28px 22px; box-shadow: none; } }
</style>
</head>
<body>
<main>
<div class="file-title">${escapeHtml(fileName)}</div>
<div class="note">只显示文字，不含图片和排版；完整内容请下载后用 Word 打开。</div>
${paragraphs || "<p>（没有文字）</p>"}
</main>
</body>
</html>`;
}

const DOCX_PREVIEW_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

// ---- 文件监听 ----

type WatchCloser = () => void;
const activeWatches = new Set<WatchCloser>();
const watchCounts = new Map<string, number>();

/** 关闭所有文件监听连接。服务退出前调用，否则 server.close() 会一直等这些长连接。 */
export function closeAllFileWatches(): void {
  for (const close of [...activeWatches]) close();
}

function fileSignature(stat: fs.Stats | null): string {
  return stat ? `${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}:${stat.size}` : "missing";
}

function watchFile(reply: FastifyReply, userId: string, resolved: ResolvedPath) {
  const count = watchCounts.get(userId) ?? 0;
  if (count >= MAX_WATCHERS_PER_USER) throw fail(429, "too_many_watchers");
  const headers: Record<string, string | number | string[]> = {};
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) headers[name] = value;
  }
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    ...headers,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
    connection: "keep-alive",
  });
  const send = (event: string, data: unknown) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  watchCounts.set(userId, count + 1);
  let closed = false;
  let watcher: fs.FSWatcher | null = null;
  let debounce: NodeJS.Timeout | null = null;
  const heartbeat = setInterval(() => res.write(":\n\n"), WATCH_HEARTBEAT_MS);
  const close = () => {
    if (closed) return;
    closed = true;
    activeWatches.delete(close);
    const left = (watchCounts.get(userId) ?? 1) - 1;
    if (left > 0) watchCounts.set(userId, left);
    else watchCounts.delete(userId);
    clearInterval(heartbeat);
    if (debounce) clearTimeout(debounce);
    watcher?.close();
    if (!res.writableEnded) res.end();
  };
  activeWatches.add(close);
  res.on("close", close);

  let last = "";
  const check = async () => {
    debounce = null;
    const stat = await fs.promises.stat(resolved.real).catch(() => null);
    const signature = fileSignature(stat);
    if (closed || signature === last) return;
    last = signature;
    send("change", { mtime: stat ? stat.mtimeMs : 0, size: stat ? stat.size : 0 });
  };

  void fs.promises.stat(resolved.real).then((stat) => {
    if (closed) return;
    last = fileSignature(stat);
    const name = path.basename(resolved.real);
    try {
      // 监听所在目录：编辑器和助手的写工具常常是"写临时文件再改名"，只监听文件本身会丢事件。
      watcher = fs.watch(path.dirname(resolved.real), { persistent: false }, (_type, changed) => {
        if (changed && changed.toString() !== name) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => void check(), WATCH_DEBOUNCE_MS);
      });
      watcher.on("error", () => {
        send("error", { message: "文件监听中断" });
        close();
      });
    } catch {
      send("error", { message: "无法监听这个文件" });
      close();
      return;
    }
    send("connected", { path: resolved.virtual });
  }, () => {
    send("error", { message: "文件不存在或已被删除" });
    close();
  });
}
// ---- 上传附件 ----

interface UploadPart {
  name: string;
  data: Buffer;
}

const CRLF = Buffer.from("\r\n");
const HEADER_END = Buffer.from("\r\n\r\n");

function boundaryOf(contentType: string | undefined): string {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? "");
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary || boundary.length > 200) throw fail(400, "bad_request");
  return boundary;
}

/** 从 Content-Disposition 里取文件名。浏览器把 UTF-8 文件名原样放在引号里，把 " 和换行写成 %22、%0A、%0D。 */
function fileNameOf(headers: string): { field: string; fileName: string | null } {
  const disposition = /^content-disposition:(.*)$/im.exec(headers)?.[1] ?? "";
  const field = /\bname="([^"]*)"/i.exec(disposition)?.[1] ?? "";
  const extended = /\bfilename\*=UTF-8''([^;\s]+)/i.exec(disposition)?.[1];
  if (extended) {
    try {
      return { field, fileName: decodeURIComponent(extended) };
    } catch {
      throw fail(400, "bad_request");
    }
  }
  const plain = /\bfilename="([^"]*)"/i.exec(disposition)?.[1];
  if (plain === undefined) return { field, fileName: null };
  return { field, fileName: plain.replace(/%22/g, '"').replace(/%0D/gi, "\r").replace(/%0A/gi, "\n") };
}

/** 解析 multipart/form-data 的结果：文件部分（字段名 files）和文本字段分开放。 */
export interface ParsedMultipart {
  files: UploadPart[];
  /** 文本字段（没有文件名的部分），例如反馈正文。 */
  fields: Record<string, string>;
}

/** 解析 multipart/form-data。文件部分和文本字段都收。 */
export function parseMultipart(body: Buffer, contentType: string | undefined): ParsedMultipart {
  const delimiter = Buffer.from(`--${boundaryOf(contentType)}`);
  const separator = Buffer.concat([CRLF, delimiter]);
  let position = body.indexOf(delimiter);
  if (position < 0) throw fail(400, "bad_request");
  position += delimiter.length;
  const files: UploadPart[] = [];
  const fields: Record<string, string> = {};
  let parts = 0;
  for (;;) {
    if (body[position] === 0x2d && body[position + 1] === 0x2d) break;
    if (body[position] !== 0x0d || body[position + 1] !== 0x0a) throw fail(400, "bad_request");
    if (++parts > MAX_ATTACHMENTS * 2 + 10) throw fail(413, "too_many_files");
    const headerStart = position + 2;
    const headerEnd = body.indexOf(HEADER_END, headerStart);
    if (headerEnd < 0) throw fail(400, "bad_request");
    const next = body.indexOf(separator, headerEnd + HEADER_END.length);
    if (next < 0) throw fail(400, "bad_request");
    const { field, fileName } = fileNameOf(body.subarray(headerStart, headerEnd).toString("utf8"));
    const data = body.subarray(headerEnd + HEADER_END.length, next);
    if (field === "files" && fileName !== null) {
      files.push({ name: fileName, data });
    } else if (field && fileName === null) {
      fields[field] = data.toString("utf8");
    }
    position = next + separator.length;
  }
  return { files, fields };
}

/** 解析 multipart/form-data，只要字段名是 files 的文件。 */
export function parseUpload(body: Buffer, contentType: string | undefined): UploadPart[] {
  return parseMultipart(body, contentType).files;
}

/** 只留文件名本身，去掉控制字符、斜杠和开头的点，按 UTF-8 字节数截短（保留扩展名）。 */
export function safeFileName(raw: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/^\.+/, "").trim();
  if (!cleaned) return "附件";
  const ext = path.extname(cleaned);
  let stem = cleaned.slice(0, cleaned.length - ext.length);
  while (Buffer.byteLength(stem + ext) > MAX_NAME_BYTES && stem.length > 0) stem = [...stem].slice(0, -1).join("");
  return stem ? `${stem}${ext}` : `附件${ext}`;
}

interface PreparedUpload {
  name: string;
  /** 写进 intake 的原文件内容；md、txt 统一存成 UTF-8。 */
  data: Buffer;
  /** pdf、docx 转出来的文字，另存为 <name>.txt。 */
  text: string | null;
}

function writeExclusive(file: string, data: Buffer | string): boolean {
  try {
    fs.writeFileSync(file, data, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** 同名文件已经存在时依次试 "方案 (2).pdf"、"方案 (3).pdf"……，原文件和转出来的 .txt 都不能覆盖已有文件。 */
function saveUpload(intakeDir: string, upload: PreparedUpload): string {
  const ext = path.extname(upload.name);
  const stem = upload.name.slice(0, upload.name.length - ext.length);
  for (let n = 1; n <= 999; n++) {
    const name = n === 1 ? upload.name : `${stem} (${n})${ext}`;
    const file = path.join(intakeDir, name);
    if (fs.existsSync(`${file}.txt`)) continue;
    if (!writeExclusive(file, upload.data)) continue;
    if (upload.text !== null && !writeExclusive(`${file}.txt`, upload.text)) {
      fs.rmSync(file, { force: true });
      continue;
    }
    return name;
  }
  throw fail(409, "bad_request", "同名附件太多，请换个文件名再上传");
}

/** 校验并转换一个附件：类型、大小、能不能读出文字。反馈附件和对话附件共用。 */
export async function prepareUpload(part: UploadPart): Promise<PreparedUpload> {
  const name = safeFileName(part.name);
  const ext = path.extname(name).toLowerCase();
  if (!(ATTACHMENT_EXTENSIONS as readonly string[]).includes(ext)) {
    throw fail(415, "file_type_not_allowed", `「${name}」不是 md、txt、pdf、docx 文件`);
  }
  if (part.data.length > MAX_ATTACHMENT_BYTES) throw fail(413, "too_many_files", `「${name}」超过 20MB`);
  const unreadable = () => fail(422, "attachment_unreadable", `「${name}」读不出文字（可能是扫描件、加密或损坏的文件）`);
  try {
    if (ext === ".md" || ext === ".txt") {
      const text = decodeTextFile(part.data);
      if (!text.trim()) throw unreadable();
      return { name, data: Buffer.from(text, "utf8"), text: null };
    }
    const text = await extractDocumentText(ext === ".pdf" ? "pdf" : "docx", part.data);
    if (!text.trim()) throw unreadable();
    return { name, data: part.data, text };
  } catch (error) {
    if (error instanceof ExtractError) throw unreadable();
    throw error;
  }
}
// ---- 各种请求 ----

async function listDirectory(resolved: ResolvedPath) {
  if (!resolved.virtualRoot) throw fail(403, "path_not_allowed");
  const stat = await fs.promises.stat(resolved.real).catch(() => null);
  if (!stat) throw fail(404, "file_not_found");
  if (!stat.isDirectory()) throw fail(400, "not_a_directory");
  const entries: { name: string; isDir: boolean; size: number; modified: string }[] = [];
  for (const dirent of await fs.promises.readdir(resolved.real, { withFileTypes: true })) {
    // 不列隐藏文件，也不跟随符号链接。
    if (dirent.name.startsWith(".") || !(dirent.isFile() || dirent.isDirectory())) continue;
    const entryStat = await fs.promises.stat(path.join(resolved.real, dirent.name)).catch(() => null);
    if (!entryStat) continue;
    entries.push({ name: dirent.name, isDir: dirent.isDirectory(), size: dirent.isDirectory() ? 0 : entryStat.size, modified: entryStat.mtime.toISOString() });
  }
  entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, "zh-Hans-CN")));
  return { entries, path: resolved.virtual };
}

async function readFile(request: FastifyRequest, reply: FastifyReply, resolved: ResolvedPath) {
  const name = path.basename(resolved.real);
  const stat = await statFile(resolved.real);
  const mime = binaryMimeOf(name);
  if (mime) {
    if (mime.startsWith("image/") && stat.size > MAX_IMAGE_BYTES) throw fail(413, "file_too_large");
    if (mime === "application/pdf") {
      allowSameOriginFrame(reply, "frame-ancestors 'self'");
      reply.header("content-disposition", contentDisposition("inline", name));
    }
    return streamFile(request, reply, resolved.real, stat, mime);
  }
  if (extOf(name) === "docx") throw fail(415, "bad_request", "Word 文件请用预览打开");
  if (stat.size > MAX_TEXT_BYTES) throw fail(413, "file_too_large");
  let content: string;
  try {
    content = decodeTextFile(await fs.promises.readFile(resolved.real));
  } catch (error) {
    if (error instanceof ExtractError) throw fail(415, "bad_request", "这个文件不是文本，不能在页面里打开");
    throw error;
  }
  return { content, language: languageOf(name), size: stat.size };
}

async function previewDocx(reply: FastifyReply, resolved: ResolvedPath) {
  const name = path.basename(resolved.real);
  if (extOf(name) !== "docx") throw fail(400, "bad_request");
  const stat = await statFile(resolved.real);
  if (stat.size > MAX_DOCX_PREVIEW_BYTES) throw fail(413, "file_too_large");
  let text: string;
  try {
    text = await extractDocumentText("docx", await fs.promises.readFile(resolved.real));
  } catch (error) {
    if (error instanceof ExtractError) throw fail(422, "attachment_unreadable", "这个 Word 文件读不出文字");
    throw error;
  }
  allowSameOriginFrame(reply, DOCX_PREVIEW_CSP);
  reply.header("referrer-policy", "no-referrer");
  reply.type("text/html; charset=utf-8");
  return docxPreviewHtml(text, name);
}

const INTAKE_PATH = "/workspace/intake";

export async function registerFileRoutes(app: FastifyInstance, deps: FileRouteDeps): Promise<void> {
  const { db, registry } = deps;

  await app.register(async (scope) => {
    // 只有这个作用域收 multipart，别的接口仍然只收 JSON。
    scope.addContentTypeParser("multipart/form-data", { parseAs: "buffer", bodyLimit: UPLOAD_BODY_LIMIT }, (_request, body, done) => {
      done(null, body);
    });
    scope.setErrorHandler((error, _request, reply) => {
      if ((error as { code?: unknown }).code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        return sendError(reply, 413, "too_many_files", undefined, { message: "附件加起来太大，请分几次上传" });
      }
      throw error;
    });

    scope.get<{ Params: { "*": string }; Querystring: { type?: string } }>("/api/files/*", async (request, reply) => {
      const userId = request.user!.id;
      const { dirs } = await registry.user(userId);
      const resolved = await resolvePath(request.params["*"], dirs, registry.skillDir);
      const type = request.query.type ?? "list";
      switch (type) {
        case "list":
          return listDirectory(resolved);
        case "read":
          return readFile(request, reply, resolved);
        case "meta": {
          const name = path.basename(resolved.real);
          const stat = await statFile(resolved.real);
          const previewKind = previewKindOf(name);
          const mime = binaryMimeOf(name) ?? (extOf(name) === "docx" ? DOCX_MIME : "text/plain");
          return { size: stat.size, modified: stat.mtime.toISOString(), language: languageOf(name), mime, ...(previewKind ? { previewKind } : {}) };
        }
        case "preview":
          return previewDocx(reply, resolved);
        case "download": {
          const stat = await statFile(resolved.real);
          reply.header("content-disposition", contentDisposition("attachment", path.basename(resolved.real)));
          reply.header("content-type", "application/octet-stream");
          reply.header("content-length", String(stat.size));
          return reply.send(fs.createReadStream(resolved.real));
        }
        case "watch":
          await statFile(resolved.real);
          watchFile(reply, userId, resolved);
          return reply;
        default:
          throw fail(400, "bad_request");
      }
    });

    scope.post<{ Params: { "*": string }; Querystring: { type?: string } }>("/api/files/*", {
      bodyLimit: UPLOAD_BODY_LIMIT,
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    }, async (request) => {
      if (request.query.type !== "upload") throw fail(400, "bad_request");
      const userId = request.user!.id;
      const { dirs } = await registry.user(userId);
      // 附件只能放进 /workspace/intake。
      const resolved = await resolvePath(request.params["*"], dirs, registry.skillDir);
      if (resolved.virtual !== INTAKE_PATH) throw fail(403, "path_not_allowed");
      if (!Buffer.isBuffer(request.body)) throw fail(400, "bad_request");
      const parts = parseUpload(request.body, request.headers["content-type"]);
      if (parts.length === 0) throw fail(400, "bad_request", "没有收到附件");
      if (parts.length > MAX_ATTACHMENTS) throw fail(413, "too_many_files");
      // 先全部检查、转换完，有一个不行就整批不保存，免得留下半批文件。
      const prepared = await Promise.all(parts.map(prepareUpload));
      fs.mkdirSync(dirs.intakeDir, { recursive: true, mode: 0o700 });
      const files: UploadedFile[] = prepared.map((upload) => {
        const name = saveUpload(dirs.intakeDir, upload);
        return {
          name,
          path: `${INTAKE_PATH}/${name}`,
          mention: `intake/${upload.text === null ? name : `${name}.txt`}`,
          size: upload.data.length,
          converted: upload.text !== null,
        };
      });
      // 审计只记个数和大小，不记文件名。
      audit(db, {
        type: "user.upload_attachments",
        actorId: userId,
        userId,
        ip: request.ip,
        detail: { count: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0) },
      });
      return { files };
    });
  });
}
