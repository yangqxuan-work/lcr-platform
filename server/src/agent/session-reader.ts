// 改编自 pi-web 0.12.2 的 lib/session-reader.ts、lib/session-stats.ts、lib/session-timing.ts 和 lib/normalize.ts。
// Copyright (c) 2026 agegr，MIT 许可证，见 apps/web/LICENSE.pi-web。
// 只保留读一个会话文件给对话界面用的部分；去掉了缓存、分叉、子 Agent、项目信息和图片延迟加载。

import fs from "node:fs";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { redactUiMessage } from "./redact.ts";
import { withoutMessageSignatures } from "./wire.ts";

type Message = Record<string, unknown> & { role: string };

export interface UiSessionContext {
  messages: Message[];
  entryIds: string[];
  oldestEntryId: string | null;
  hasMore: boolean;
  turnsBefore: number;
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
}

export interface SessionFileStats {
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTimestamp(timestamp: string): number | undefined {
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : undefined;
}

/** 界面统一用 { type, toolCallId, toolName, input } 表示工具调用。 */
function normalizeToolCalls(message: Message): Message {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
  const content = message.content.map((block: unknown) => {
    if (!isRecord(block) || block.type !== "toolCall") return block;
    const input = isRecord(block.input) ? block.input : isRecord(block.arguments) ? block.arguments : {};
    return {
      type: "toolCall",
      toolCallId: typeof block.toolCallId === "string" ? block.toolCallId : typeof block.id === "string" ? block.id : "",
      toolName: typeof block.toolName === "string" ? block.toolName : typeof block.name === "string" ? block.name : "",
      input,
    };
  });
  return { ...message, content };
}

function entryToUiMessage(entry: SessionEntry): Message | null {
  switch (entry.type) {
    case "message": {
      const raw = entry.message as unknown as Message;
      // 会话里的 system 消息是给模型的提示词和工具清单，不是对话内容。
      if (raw.role === "system") return null;
      // 发往浏览器的消息只留工具名/状态（含白名单 details），完整记录在磁盘文件里。
      let message = redactUiMessage(normalizeToolCalls(withoutMessageSignatures(raw))) as Message;
      if (message.role === "assistant" && typeof message.content === "string") {
        message = { ...message, content: [{ type: "text", text: message.content }] };
      }
      return message;
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: { tokensBefore: entry.tokensBefore, firstKeptEntryId: entry.firstKeptEntryId },
        timestamp: parseTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*对话曾经走过另一个分支，回来时带回了这段总结：*\n\n${entry.summary}`,
        timestamp: parseTimestamp(entry.timestamp),
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseTimestamp(entry.timestamp),
      };
    default:
      return null;
  }
}

/** 只有用户、助手消息和压缩分隔线占 tail 的名额，工具结果不算。 */
function countsTowardTail(entry: SessionEntry): boolean {
  if (entry.type === "compaction") return true;
  if (entry.type !== "message") return false;
  const role = (entry.message as { role?: string }).role;
  return role === "user" || role === "assistant";
}

/** 从叶子往根走，最多取 tail 条可见消息；返回时按时间顺序。 */
export function sliceActiveBranch(entries: SessionEntry[], leafId: string | null, tail: number, excludeLeaf = false): SessionEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  let leaf = leafId ? byId.get(leafId) : entries.at(-1);
  if (excludeLeaf) leaf = leaf?.parentId ? byId.get(leaf.parentId) : undefined;
  const rawCap = Math.max(200, tail * 6);
  const chain: SessionEntry[] = [];
  let visible = 0;
  for (let current = leaf; current; current = current.parentId ? byId.get(current.parentId) : undefined) {
    chain.push(current);
    if (countsTowardTail(current)) visible += 1;
    if (visible >= tail || chain.length >= rawCap) break;
  }
  return chain.reverse();
}

function isTurnAnchor(entry: SessionEntry): boolean {
  if (entry.type === "compaction") return true;
  return entry.type === "message" && (entry.message as { role?: string }).role === "user";
}

function countTurnsBefore(entries: SessionEntry[], oldest: SessionEntry): number {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  let turns = 0;
  for (let current = oldest.parentId ? byId.get(oldest.parentId) : undefined; current; current = current.parentId ? byId.get(current.parentId) : undefined) {
    if (isTurnAnchor(current)) turns += 1;
  }
  return turns;
}

/** 当前分支上最近一次的思考强度和模型。 */
function sessionSettings(entries: SessionEntry[], leafId: string | null): Pick<UiSessionContext, "thinkingLevel" | "model"> {
  if (leafId === null) return { thinkingLevel: "off", model: null };
  const branch = sliceActiveBranch(entries, leafId, Number.MAX_SAFE_INTEGER);
  let thinkingLevel: string | undefined;
  let changedModel: UiSessionContext["model"] | undefined;
  let answeredModel: UiSessionContext["model"] | undefined;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (thinkingLevel === undefined && entry.type === "thinking_level_change") thinkingLevel = entry.thinkingLevel;
    if (changedModel === undefined && entry.type === "model_change") changedModel = { provider: entry.provider, modelId: entry.modelId };
    if (answeredModel === undefined && entry.type === "message") {
      const message = entry.message as { role?: string; provider?: unknown; model?: unknown };
      if (message.role === "assistant" && typeof message.provider === "string" && typeof message.model === "string") {
        answeredModel = { provider: message.provider, modelId: message.model };
      }
    }
  }
  return { thinkingLevel: thinkingLevel ?? "off", model: changedModel ?? answeredModel ?? null };
}

export function buildUiContext(entries: SessionEntry[], leafId: string | null, options: { tail: number; beforeId?: string }): UiSessionContext {
  const start = options.beforeId ?? leafId;
  const sliced = start === null ? [] : sliceActiveBranch(entries, start, options.tail, options.beforeId !== undefined);
  const hasMore = Boolean(sliced[0]?.parentId);
  const messages: Message[] = [];
  const entryIds: string[] = [];
  for (const entry of sliced) {
    const message = entryToUiMessage(entry);
    if (message) {
      messages.push(message);
      entryIds.push(entry.id);
    }
  }
  return {
    messages,
    entryIds,
    oldestEntryId: sliced[0]?.id ?? null,
    hasMore,
    turnsBefore: hasMore ? countTurnsBefore(entries, sliced[0]) : 0,
    ...sessionSettings(entries, leafId),
  };
}

export function computeSessionStats(entries: SessionEntry[]): SessionFileStats {
  const stats: SessionFileStats = {
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolResults: 0,
    totalMessages: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  };
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as { role?: string; content?: unknown; usage?: Record<string, unknown> };
    if (message.role === "system") continue;
    stats.totalMessages += 1;
    if (message.role === "user") stats.userMessages += 1;
    if (message.role === "toolResult") stats.toolResults += 1;
    if (message.role === "assistant") {
      stats.assistantMessages += 1;
      if (Array.isArray(message.content)) stats.toolCalls += message.content.filter((block) => isRecord(block) && block.type === "toolCall").length;
    }
    const usage = message.usage;
    if (usage && (message.role === "assistant" || message.role === "toolResult")) {
      stats.tokens.input += Number(usage.input ?? 0);
      stats.tokens.output += Number(usage.output ?? 0);
      stats.tokens.cacheRead += Number(usage.cacheRead ?? 0);
      stats.tokens.cacheWrite += Number(usage.cacheWrite ?? 0);
      stats.cost += Number((usage.cost as { total?: unknown } | undefined)?.total ?? 0);
    }
  }
  const { tokens } = stats;
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return stats;
}

/** 从每条用户消息开始，到下一条用户消息之前的时间算作 Agent 在干活。 */
export function computeSessionTotalActiveMs(entries: SessionEntry[]): number {
  let total = 0;
  let previous: number | undefined;
  for (const entry of entries) {
    if (!["message", "compaction", "branch_summary", "custom_message"].includes(entry.type)) continue;
    const timestamp = parseTimestamp(entry.timestamp);
    if (timestamp === undefined) continue;
    const role = entry.type === "message" ? (entry.message as { role?: string }).role : undefined;
    if (role !== "user" && previous !== undefined && timestamp > previous) total += timestamp - previous;
    previous = timestamp;
  }
  return total;
}

function firstUserText(entries: SessionEntry[]): string {
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as { role?: string; content?: unknown };
    if (message.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      const text = message.content.find((block) => isRecord(block) && block.type === "text") as { text?: string } | undefined;
      if (text?.text) return text.text;
    }
  }
  return "(没有消息)";
}

/** 会话详情接口的返回值，形状和 pi-web 的 GET /api/sessions/:id 一致。 */
export function readSessionDetail(manager: SessionManager, filePath: string, options: { tail: number; beforeId?: string }) {
  const entries = manager.getEntries();
  const leafId = manager.getLeafId();
  const header = manager.getHeader();
  const stats = computeSessionStats(entries);
  let modified = header?.timestamp ?? new Date().toISOString();
  try {
    modified = fs.statSync(filePath).mtime.toISOString();
  } catch {
    // 新会话还没写盘，用创建时间。
  }
  const latest = entries.at(-1);
  return {
    sessionId: manager.getSessionId(),
    filePath: "",
    info: header
      ? {
          path: "",
          id: header.id,
          cwd: "/workspace",
          name: manager.getSessionName(),
          created: header.timestamp,
          modified,
          messageCount: stats.totalMessages,
          firstMessage: firstUserText(entries),
          transient: !fs.existsSync(filePath),
        }
      : null,
    leafId,
    tree: [],
    snapshotRevision: `${entries.length}:${latest?.id ?? ""}:${leafId ?? ""}`,
    context: buildUiContext(entries, leafId, options),
    stats,
    totalActiveMs: computeSessionTotalActiveMs(entries),
  };
}
