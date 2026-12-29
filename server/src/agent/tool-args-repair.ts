import type { StreamFn } from "@earendil-works/pi-agent-core";
import { parseJsonWithRepair, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";

// Pi 的 parseToolCallArguments 在参数文本不是单个 JSON 对象时给出 argumentsError，原文接在这个标记后面。
const RAW_MARKER = "\n\nReceived arguments:\n";

function firstObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** 参数文本是「一个完整 JSON 对象 + 多余内容」时返回第一个对象；其他任何情况返回 undefined（保持报错）。 */
export function repairToolArguments(argumentsError: string): ToolCall["arguments"] | undefined {
  const at = argumentsError.indexOf(RAW_MARKER);
  if (at < 0) return undefined;
  const raw = argumentsError.slice(at + RAW_MARKER.length);
  const start = raw.search(/\S/);
  if (start < 0 || raw[start] !== "{") return undefined;
  const end = firstObjectEnd(raw, start);
  if (end < 0 || raw.slice(end).trim() === "") return undefined;
  try {
    const value: unknown = parseJsonWithRepair(raw.slice(start, end));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as ToolCall["arguments"]) : undefined;
  } catch {
    return undefined;
  }
}

export function repairToolCalls(message: AssistantMessage): void {
  for (const block of message.content) {
    if (block.type !== "toolCall" || typeof block.argumentsError !== "string") continue;
    const repaired = repairToolArguments(block.argumentsError);
    if (!repaired) continue;
    block.arguments = repaired;
    delete block.argumentsError;
    console.warn(`[tool-args] 参数 JSON 后面有多余内容，已取第一个完整对象继续：${JSON.stringify(block.name)}`);
  }
}

/** Agent 循环在工具校验前通过 result() 取最终消息；这里在返回前修复，所有工具（含插件工具）共用。 */
export function withToolArgumentRepair(streamFn: StreamFn): StreamFn {
  return async (model, context, options) => {
    const response = await streamFn(model, context, options);
    const result = response.result.bind(response);
    response.result = async () => {
      const message = await result();
      repairToolCalls(message);
      return message;
    };
    return response;
  };
}
