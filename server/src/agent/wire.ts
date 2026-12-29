// 改编自 pi-web 0.12.2 的 lib/agent-event-wire.ts 和 lib/message-signatures.ts。
// Copyright (c) 2026 agegr，MIT 许可证，见 apps/web/LICENSE.pi-web。
// 删掉了 codemode 和嵌套工具调用相关的部分。

/** Pi 会话事件推给浏览器之前的形状转换：去掉浏览器用不到或不该看到的字段。 */

export interface AgentEventLike {
  type: string;
  [key: string]: unknown;
}

const OMITTED_EVENT_TYPES = new Set(["turn_start", "turn_end", "entry_appended"]);
const SIGNATURE_FIELDS = ["thinkingSignature", "textSignature", "thoughtSignature"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function withoutContentSignatures<T>(block: T): T {
  if (!isObject(block) || !SIGNATURE_FIELDS.some((field) => Object.hasOwn(block, field))) return block;
  const content = { ...block };
  for (const field of SIGNATURE_FIELDS) delete content[field];
  return content as T;
}

export function withoutMessageSignatures<T>(message: T): T {
  if (!isObject(message) || message.role !== "assistant" || !Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map((block: unknown) => {
    const projected = withoutContentSignatures(block);
    changed ||= projected !== block;
    return projected;
  });
  return changed ? ({ ...message, content } as T) : message;
}

function toolCallMetadata(event: Record<string, unknown>): { id: string; toolName: string } | null {
  if ((event.type !== "toolcall_start" && event.type !== "toolcall_delta") || !isObject(event.partial)) return null;
  const content = event.partial.content;
  const contentIndex = event.contentIndex;
  if (!Array.isArray(content) || typeof contentIndex !== "number") return null;
  const block = content[contentIndex];
  if (!isObject(block) || block.type !== "toolCall") return null;
  const id = typeof block.id === "string" ? block.id : typeof block.toolCallId === "string" ? block.toolCallId : null;
  const toolName = typeof block.name === "string" ? block.name : typeof block.toolName === "string" ? block.toolName : null;
  return id !== null && toolName !== null ? { id, toolName } : null;
}

function isSystemMessageEvent(event: AgentEventLike): boolean {
  return (event.type === "message_start" || event.type === "message_end") && isObject(event.message) && event.message.role === "system";
}

/** 嵌套工具调用（另一个工具发起的）不推给浏览器。我们没有 codemode，正常不会出现。 */
function isNestedToolExecutionEvent(event: AgentEventLike): boolean {
  return typeof event.parentToolCallId === "string" && event.parentToolCallId !== "";
}

export function toClientAgentEvent(event: AgentEventLike): AgentEventLike | null {
  if (OMITTED_EVENT_TYPES.has(event.type)) return null;
  if (isSystemMessageEvent(event)) return null;
  if (event.type === "message_start" || event.type === "message_end") {
    const message = withoutMessageSignatures(event.message);
    if (message !== event.message) event = { ...event, message };
  }
  if (event.type === "message_start" && isObject(event.message) && event.message.role !== "assistant") {
    return { type: "message_start", message: { role: event.message.role } };
  }

  if (event.type === "message_update") {
    if (!isObject(event.assistantMessageEvent)) return null;
    let update = event.assistantMessageEvent;
    if ("toolCall" in update) {
      const toolCall = withoutContentSignatures(update.toolCall);
      if (toolCall !== update.toolCall) update = { ...update, toolCall };
    }
    if (!("partial" in update)) return { type: "message_update", assistantMessageEvent: update };
    const metadata = toolCallMetadata(update);
    const { partial: _partial, ...delta } = update;
    void _partial;
    return { type: "message_update", assistantMessageEvent: metadata ? { ...delta, ...metadata } : delta };
  }

  if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
    if (isNestedToolExecutionEvent(event)) return null;
    if (event.type === "tool_execution_start") return event;
    if (event.type === "tool_execution_update") {
      return { type: "tool_execution_update", toolCallId: event.toolCallId, toolName: event.toolName, partialResult: event.partialResult };
    }
    return { type: "tool_execution_end", toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError };
  }

  if (event.type === "agent_end") return { type: "agent_end" };
  return event;
}

/** 连上时已经作为快照发出的流式消息，后续同一对象的事件不再重复发。 */
export function isEventIncludedInSnapshot(event: AgentEventLike, snapshot: unknown): boolean {
  return snapshot !== undefined && (event.type === "message_start" || event.type === "message_update") && event.message === snapshot;
}
