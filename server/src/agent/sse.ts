// 改编自 pi-web 0.12.2 的 lib/agent-event-stream.ts。
// Copyright (c) 2026 agegr，MIT 许可证，见 apps/web/LICENSE.pi-web。
// 原文件基于 Web ReadableStream，这里改成直接写 Node 的响应对象（Fastify reply.raw）。

import type { FastifyReply, FastifyRequest } from "fastify";
import { redactAgentEvent } from "./redact.ts";
import { isEventIncludedInSnapshot, toClientAgentEvent, type AgentEventLike } from "./wire.ts";

export interface AgentEventStreamSession {
  readonly isStreaming: boolean;
  readonly streamingMessage: unknown;
  isAlive(): boolean;
  onEvent(listener: (event: AgentEventLike) => void): () => void;
  /** 还没被回复的扩展 UI 请求 id（重连时前端用它补齐对话框）。 */
  pendingExtensionUiRequestIds?(): string[];
}

const HEARTBEAT_INTERVAL_MS = 30_000;
/** 客户端读得慢（手机熄屏、后台标签页）时，积压超过这个值就丢掉后面能补回来的增量事件。 */
const STREAM_HIGH_WATER_MARK_BYTES = 512 * 1024;
/** 积压超过这个值直接断开，客户端会重连并重新拿快照。 */
const BACKLOG_LIMIT_BYTES = 16 * 1024 * 1024;
/** 同一个工具调用的进度更新在这个时间窗口内只发最后一条。 */
export const TOOL_UPDATE_COALESCE_MS = 150;

/** *_delta 会被对应的 *_end 覆盖，工具进度会被下一条进度或结束事件覆盖，丢了也能补回来。 */
function isDroppableEvent(event: AgentEventLike): boolean {
  if (event.type === "tool_execution_update") return true;
  if (event.type !== "message_update") return false;
  const update = event.assistantMessageEvent as { type?: unknown } | null | undefined;
  return typeof update?.type === "string" && update.type.endsWith("_delta");
}

type StreamCloser = () => void;
const activeStreams = new Set<StreamCloser>();

/** 关闭所有 SSE 连接。服务退出前调用，否则 server.close() 会一直等这些长连接。 */
export function closeAllAgentEventStreams(): void {
  for (const close of [...activeStreams]) close();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 先把响应头发出去，等会话准备好、监听装上之后再发快照。 */
export function streamAgentEvents(
  request: FastifyRequest,
  reply: FastifyReply,
  sessionId: string,
  sessionPromise: Promise<AgentEventStreamSession>,
): void {
  const res = reply.raw;
  // onRequest 里设的安全头在 hijack 之后不会自动带上，这里手动合进去。
  const headers: Record<string, string | number | string[]> = {};
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) headers[name] = value;
  }
  reply.hijack();
  res.writeHead(200, {
    ...headers,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
    connection: "keep-alive",
  });

  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;
  const pendingToolUpdates = new Map<unknown, AgentEventLike>();
  let toolUpdateTimer: ReturnType<typeof setTimeout> | null = null;
  let droppedEvents = 0;

  const cleanup = (mode: "end" | "destroy") => {
    if (closed) return;
    closed = true;
    activeStreams.delete(closeForShutdown);
    if (heartbeat !== null) clearInterval(heartbeat);
    if (toolUpdateTimer !== null) clearTimeout(toolUpdateTimer);
    pendingToolUpdates.clear();
    unsubscribe?.();
    unsubscribe = null;
    if (mode === "destroy") res.destroy();
    else res.end();
  };
  const closeForShutdown = () => cleanup("destroy");
  activeStreams.add(closeForShutdown);

  const writeText = (text: string, droppable = false) => {
    if (closed) return;
    if (res.destroyed || !res.writable) {
      cleanup("destroy");
      return;
    }
    const queuedBytes = res.writableLength;
    if (droppable && queuedBytes > STREAM_HIGH_WATER_MARK_BYTES) {
      droppedEvents += 1;
      if (droppedEvents === 1 || droppedEvents % 500 === 0) {
        request.log.warn({ sessionId, queuedBytes, droppedEvents }, "SSE 客户端读得慢，丢弃增量事件");
      }
      return;
    }
    if (queuedBytes > BACKLOG_LIMIT_BYTES) {
      request.log.warn({ sessionId, queuedBytes }, "SSE 积压过多，断开让客户端重连");
      cleanup("destroy");
      return;
    }
    res.write(text);
  };
  const send = (data: unknown, droppable = false) => writeText(`data: ${JSON.stringify(data)}\n\n`, droppable);

  const flushToolUpdates = () => {
    toolUpdateTimer = null;
    const updates = [...pendingToolUpdates.values()];
    pendingToolUpdates.clear();
    for (const update of updates) send(update, true);
  };
  const sendClientEvent = (event: AgentEventLike) => {
    if (event.type === "tool_execution_update") {
      pendingToolUpdates.set(event.toolCallId, event);
      toolUpdateTimer ??= setTimeout(flushToolUpdates, TOOL_UPDATE_COALESCE_MS);
      return;
    }
    // 结束事件之后再到的进度会让前端以为工具又在运行，所以先把排队的进度丢掉。
    if (event.type === "tool_execution_end") pendingToolUpdates.delete(event.toolCallId);
    else if (event.type === "agent_end") pendingToolUpdates.clear();
    send(event, isDroppableEvent(event));
  };
  const forwardEvent = (event: AgentEventLike, snapshot: unknown) => {
    if (isEventIncludedInSnapshot(event, snapshot)) return;
    const clientEvent = toClientAgentEvent(event);
    // 工具调用的参数和结果正文不给浏览器（保底 + wire.ts 投影之外的一层）。
    if (clientEvent) sendClientEvent(redactAgentEvent(clientEvent) as AgentEventLike);
  };

  const publishSession = async () => {
    try {
      const session = await sessionPromise;
      if (closed) return;
      if (!session.isAlive()) {
        cleanup("end");
        return;
      }
      const buffered: AgentEventLike[] = [];
      let snapshotPublished = false;
      let snapshot: unknown;
      const stopListening = session.onEvent((event) => {
        if (event.type === "session_shutdown") {
          cleanup("end");
          return;
        }
        if (!snapshotPublished) buffered.push(event);
        else forwardEvent(event, snapshot);
      });
      if (closed) {
        stopListening();
        return;
      }
      unsubscribe = stopListening;
      snapshot = session.streamingMessage;
      send({
        type: "connected",
        sessionId,
        isStreaming: session.isStreaming,
        pendingExtensionUiIds: session.pendingExtensionUiRequestIds?.() ?? [],
      });
      for (const event of buffered) forwardEvent(event, snapshot);
      if (snapshot !== undefined && snapshot !== null) forwardEvent({ type: "message_start", message: snapshot }, undefined);
      snapshotPublished = true;
    } catch (error) {
      if (closed) return;
      send({ type: "startup_error", errorMessage: `Agent 启动失败：${errorMessage(error)}` });
      cleanup("end");
    }
  };

  res.on("close", () => cleanup("destroy"));
  heartbeat = setInterval(() => writeText(":\n\n"), HEARTBEAT_INTERVAL_MS);
  // 先发一个注释行把响应头推出去；前端等后面的 connected 事件才认为连上了。
  writeText(":\n\n");
  void publishSession();
}
