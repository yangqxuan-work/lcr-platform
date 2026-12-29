// 浏览器脱敏层（ADR：处理详情只显示工具名和状态）。
// 发往浏览器的内容只保留：工具名、调用 id、状态、耗时；只有报告工具的 details
// （报告文件名）原样保留，检索工具的 details 一律删掉；写入/编辑类工具参数只留
// 路径字段（「已写入文件」胶囊用）。大模型思考内容、助手正文、用户消息不受影响。
// 磁盘上的会话文件是完整记录，本模块只读不改，供之后的管理员审计页读取。

import { ERF_REPORT_TOOL_NAME } from "../legal/tools.ts";
import { ERF_FIND_STATUTES_TOOL_NAME, ERF_GET_STATUTE_TOOL_NAME, ERF_VERIFY_STATUTES_TOOL_NAME } from "../legal/statute-tools.ts";
import type { LegalStatuteCardItem, LegalStatuteDetails } from "@lcr/shared";

/** details 白名单：只有报告文件名要给用户看，检索细节不出后端；法条工具保留北大法宝展示卡片。 */
const DETAILS_WHITELIST = new Set<string>([ERF_REPORT_TOOL_NAME]);
const STATUTE_TOOL_NAMES = new Set<string>([
  ERF_FIND_STATUTES_TOOL_NAME,
  ERF_GET_STATUTE_TOOL_NAME,
  ERF_VERIFY_STATUTES_TOOL_NAME,
]);

/** 错误/进度文案限长。 */
const TEXT_MAX = 160;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 只保留法条卡片的公开字段，去掉内部编号和任何未知字段。 */
function sanitizeStatute(value: unknown): LegalStatuteCardItem | null {
  if (!isRecord(value)) return null;
  const law = textField(value.law);
  const article = textField(value.article);
  const text = textField(value.text);
  if (!law || !article || !text) return null;
  return {
    law,
    article,
    kind: textField(value.kind),
    text,
    issued_by: textField(value.issued_by),
    url: textField(value.url).startsWith("https://www.pkulaw.com/") ? textField(value.url) : "",
  };
}

/** 法条工具的 details：按 action 只保留白名单里的展示字段，其他一律丢弃。 */
export function sanitizeStatuteDetails(details: unknown): LegalStatuteDetails | undefined {
  if (!isRecord(details) || details.kind !== "statutes") return undefined;
  if (details.action === "find") {
    const query = isRecord(details.query) ? details.query : {};
    const statutes = (Array.isArray(details.statutes) ? details.statutes : [])
      .map(sanitizeStatute)
      .filter((statute): statute is LegalStatuteCardItem => statute !== null);
    return {
      kind: "statutes",
      action: "find",
      query: {
        ...(typeof query.crime === "string" && query.crime ? { crime: query.crime } : {}),
        textPreview: textField(query.textPreview),
      },
      statutes,
    };
  }
  if (details.action === "get") {
    const query = isRecord(details.query) ? details.query : {};
    return {
      kind: "statutes",
      action: "get",
      query: { law_title: textField(query.law_title), article_number: textField(query.article_number) },
      statute: sanitizeStatute(details.statute),
    };
  }
  if (details.action === "verify") {
    const checks = (Array.isArray(details.checks) ? details.checks : [])
      .filter(isRecord)
      .map((check) => {
        const status: "matched" | "not_found" | "uncertain" =
          check.status === "matched" || check.status === "uncertain" ? check.status : "not_found";
        return {
          law_title: textField(check.law_title),
          article_number: textField(check.article_number),
          status,
          note: typeof check.note === "string" ? check.note : null,
          statute: sanitizeStatute(check.statute),
        };
      });
    return { kind: "statutes", action: "verify", checks };
  }
  return undefined;
}

// 与 apps/web/src/lib/tool-names.ts 保持同一套判定：Pi 自带 write/edit，
// MCP 服务会暴露 write_x / x.write / edit_x / x.edit / str_replace 等变体。
function isWriteToolName(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return name === "write" || name.startsWith("write_") || name.endsWith(".write") || name.endsWith("_write");
}

function isEditToolName(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return name === "edit"
    || name.startsWith("edit_")
    || name.endsWith(".edit")
    || name.endsWith("_edit")
    || name.includes("str_replace")
    || name.includes("replace_editor");
}

function isFileWritingToolName(toolName: string): boolean {
  return isWriteToolName(toolName) || isEditToolName(toolName);
}

/**
 * 工具参数脱敏：写入/编辑类工具只留 path / file_path（写文件胶囊用），
 * 其余工具的参数一律清空。
 */
export function redactToolArgs(toolName: string, args: unknown): Record<string, unknown> {
  if (!isFileWritingToolName(toolName) || !isRecord(args)) return {};
  const out: Record<string, unknown> = {};
  for (const key of ["path", "file_path"]) {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) out[key] = value;
  }
  return out;
}

/** 去掉 ANSI 转义和路径（/ 或 \ 片段），只留可读的话。 */
function stripNoise(text: string): string {
  return text
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[`'"]?[^\s`'"]*[\\/][^\s`'"]*[`'"]?/g, "…");
}

function firstLine(text: string): string | null {
  const first = text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
  const normalized = first.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  return normalized.length > TEXT_MAX ? `${normalized.slice(0, TEXT_MAX - 3)}...` : normalized;
}

/** 工具失败的简短文案：第一行、去掉路径和堆栈、限长。 */
export function redactErrorText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return firstLine(stripNoise(value));
}

/** 工具进度：取 partialResult 文本的最后一行非空内容，压成一行、限长。 */
function progressText(partialResult: unknown): string | null {
  if (!isRecord(partialResult)) return null;
  const content = partialResult.content;
  if (!Array.isArray(content)) return null;
  const lines: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") lines.push(block.text);
  }
  const allLines = lines.join("\n").split(/\r?\n/);
  let latest = "";
  for (let index = allLines.length - 1; index >= 0; index -= 1) {
    const line = allLines[index].trim();
    if (line) {
      latest = line;
      break;
    }
  }
  if (!latest) return null;
  const cleaned = firstLine(stripNoise(latest)) ?? "";
  return cleaned || null;
}

/** 助手消息的内容块：thinking 原样，toolCall 只留 id/名字和（写入类的）路径参数。 */
function redactAssistantContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const blocks = content.map((block) => {
    if (!isRecord(block) || block.type !== "toolCall") return block;
    const toolName = typeof block.toolName === "string"
      ? block.toolName
      : typeof block.name === "string" ? block.name : "";
    const args = isRecord(block.input) ? block.input : isRecord(block.arguments) ? block.arguments : {};
    const next: Record<string, unknown> = { ...block };
    next.input = redactToolArgs(toolName, args);
    delete next.arguments;
    delete next.customInput;
    delete next.partialJson;
    delete next.partialArgs;
    changed = true;
    return next;
  });
  return changed ? blocks : content;
}

function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

/** 工具结果正文一律不发给浏览器（对话里只显示步骤名和状态）；失败只给一句简短原因。 */
function redactToolResultMessage(message: Record<string, unknown>): Record<string, unknown> {
  const toolName = String(message.toolName ?? "");
  const result: Record<string, unknown> = { ...message, content: [] };
  if (message.isError === true) {
    const error = textOfContent(message.content);
    const short = error ? redactErrorText(error) : null;
    if (short) result.content = [{ type: "text", text: short }];
  }
  if (STATUTE_TOOL_NAMES.has(toolName)) {
    const sanitized = sanitizeStatuteDetails(message.details);
    result.details = sanitized;
  } else if (!DETAILS_WHITELIST.has(toolName)) {
    result.details = undefined;
  }
  return result;
}

/**
 * 一条消息（历史读取路径 buildUiContext 的产物、SSE 的 message_start /
 * message_end 共用）：assistant 的 toolCall 参数脱敏，toolResult 正文脱敏。
 * 其余角色（user、custom 等）原样返回。
 */
export function redactUiMessage(message: unknown): unknown {
  if (!isRecord(message)) return message;
  if (message.role === "assistant") {
    const content = redactAssistantContent(message.content);
    return content === message.content ? message : { ...message, content };
  }
  if (message.role === "toolResult") return redactToolResultMessage(message);
  return message;
}

/**
 * SSE 实时路径上的一个事件（toClientAgentEvent 之后调用）：
 * 工具进度只留一句简短文本，工具调用参数不发给浏览器。
 */
export function redactAgentEvent(event: unknown): unknown {
  if (!isRecord(event)) return event;
  switch (event.type) {
    case "tool_execution_start":
      return { type: "tool_execution_start", toolCallId: event.toolCallId, toolName: event.toolName };
    case "tool_execution_update": {
      const out: Record<string, unknown> = {
        type: "tool_execution_update",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
      };
      const progress = progressText(event.partialResult);
      if (progress) out.progress = progress;
      return out;
    }
    case "tool_execution_end": {
      const out: Record<string, unknown> = {
        type: "tool_execution_end",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError === true,
      };
      if (typeof event.durationMs === "number") out.durationMs = event.durationMs;
      return out;
    }
    case "message_start":
    case "message_end":
      return { ...event, message: redactUiMessage(event.message) };
    case "message_update": {
      const update = event.assistantMessageEvent;
      if (!isRecord(update)) return event;
      if (update.type === "toolcall_delta") {
        return { ...event, assistantMessageEvent: { ...update, delta: "" } };
      }
      if (update.type === "toolcall_end" && isRecord(update.toolCall)) {
        const name = typeof update.toolCall.name === "string" ? update.toolCall.name : "";
        return {
          ...event,
          assistantMessageEvent: {
            ...update,
            toolCall: { id: update.toolCall.id, name, arguments: redactToolArgs(name, update.toolCall.arguments) },
          },
        };
      }
      return event;
    }
    default:
      return event;
  }
}