// 对话审计的采集与存储（批 E）。
// 三层：元数据（SQLite 长期）← chat_audit_sessions / chat_audit_events；
// 正文：<systemDir>/audit/YYYY-MM/<sessionId>.jsonl.gz，追加式（每次 flush 追加一个 gzip member）；
// 聚合：chat_audit_daily（按日，长期）。
// 所有写入都先过 sanitize.ts 脱敏；任何一步失败都只记日志并丢弃，绝不把异常抛回会话。

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { ChatAuditEvent, ChatAuditSessionStatus } from "@lcr/shared";
import type { Database } from "../db.ts";
import type { AgentEventLike } from "../agent/wire.ts";
import { isRecord, sanitizeEvent, sanitizeSummary, type SanitizeContext } from "./sanitize.ts";
import {
  insertAuditEvents,
  insertAuditSession,
  recomputeAuditDaily,
  purgeAuditSessionBodies,
  setAuditPurgeAt,
  updateAuditSession,
  type EventRowInput,
} from "./store.ts";

/** 正文文件保留天数；元数据与按日聚合永久保留。 */
export const CHAT_AUDIT_BODY_RETENTION_DAYS = 180;
const DEFAULT_FLUSH_INTERVAL_MS = 2_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ChatAuditLogger {
  error(message: string): void;
  warn?(message: string): void;
}

export interface ChatAuditStoreOptions {
  db: Database;
  /** <systemDir>/audit（在用户目录之外，模型的文件工具永远读不到）。 */
  auditDir: string;
  logger?: ChatAuditLogger;
  now?: () => Date;
  flushIntervalMs?: number;
}

/** LiveSession 注入的审计入口（见 live-session.ts）；实现必须保证不抛异常。 */
export interface ChatAuditSink {
  /** 会话建立后调用一次。 */
  start(): void;
  /** 会话里产生的每一条事件（Pi 事件流 + LiveSession 合成的错误事件）。 */
  onEvent(event: AgentEventLike): void;
  /** 用户提交的提示词（模板已展开）。 */
  onUserPrompt(text: string, images: unknown): void;
  /** 会话关闭：最后一次落盘。 */
  close(): Promise<void>;
}

export function auditDayKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function auditMonthKey(now: Date): string {
  return auditDayKey(now).slice(0, 7);
}

/** 背景异步的哨兵：防止同一会话两个 flush 同时写文件。 */
interface PendingBody {
  seq: number;
  at: number;
  event: unknown;
}

export class ChatAuditRecorder implements ChatAuditSink {
  private readonly db: Database;
  private readonly auditDir: string;
  private readonly userId: string;
  private readonly sessionId: string;
  private readonly cwd: string;
  private readonly intakeDirs: string[];
  private readonly staticRoots: string[];
  private readonly logger: ChatAuditLogger;
  private readonly now: () => Date;
  private readonly flushIntervalMs: number;

  private readonly toolCalls = new Map<string, { name: string; args: Record<string, unknown> }>();
  private readonly pending: PendingBody[] = [];
  private readonly eventRows: EventRowInput[] = [];
  private readonly toolNameSet = new Set<string>();
  private readonly caseFileSet = new Set<string>();
  private seq = 0;
  private started = false;
  private closed = false;
  private startedAt = 0;
  private lastAt = 0;
  private status: ChatAuditSessionStatus = "ok";
  private promptCount = 0;
  private toolCallCount = 0;
  private errorCount = 0;
  private bodyBytes = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;

  constructor(options: ChatAuditStoreOptions & {
    userId: string;
    sessionId: string;
    /** 相对路径解析基准（用户工作目录）。 */
    cwd: string;
    intakeDirs: string[];
    staticRoots: string[];
  }) {
    this.db = options.db;
    this.auditDir = options.auditDir;
    this.userId = options.userId;
    this.sessionId = options.sessionId;
    this.cwd = options.cwd;
    this.intakeDirs = options.intakeDirs;
    this.staticRoots = options.staticRoots;
    this.logger = options.logger ?? { error: (m) => console.error(m) };
    this.now = options.now ?? (() => new Date());
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  }

  get bodyFile(): string {
    return path.join(this.auditDir, this.monthDir(), `${this.sessionId}.jsonl.gz`);
  }

  /** 正文固定写在会话开始的那个月目录下（与 routes 的查找一致）。 */
  private monthDir(): string {
    return auditMonthKey(this.startedAt > 0 ? new Date(this.startedAt) : this.now());
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    const at = this.now().getTime();
    this.startedAt = at;
    this.lastAt = at;
    try {
      insertAuditSession(this.db, { sessionId: this.sessionId, userId: this.userId, startedAt: at });
    } catch (error) {
      this.fail("开始记录", error);
      return;
    }
    this.scheduleFlush();
  }

  onEvent(event: AgentEventLike): void {
    try {
      if (this.closed) return;
      const at = this.now().getTime();
      this.lastAt = Math.max(this.lastAt, at);
      if (event.type === "tool_execution_start") {
        const id = String(event.toolCallId ?? "");
        if (id) {
          this.toolCalls.set(id, {
            name: String(event.toolName ?? ""),
            args: isRecord(event.args) ? event.args : {},
          });
        }
      }
      if (this.keepInBody(event.type)) {
        this.enqueueBody(at, sanitizeEvent(event, this.sanitizeContext()));
      }
      this.applyMetadata(event, at);
      this.scheduleFlush();
    } catch (error) {
      this.fail("处理事件", error);
    }
  }

  onUserPrompt(text: string, images: unknown): void {
    try {
      if (this.closed) return;
      const at = this.now().getTime();
      this.lastAt = Math.max(this.lastAt, at);
      const entry: Record<string, unknown> = { type: "user_prompt", text };
      const list = Array.isArray(images) ? images : [];
      if (list.length > 0) entry.attachments = list;
      const seq = this.enqueueBody(at, sanitizeEvent(entry, this.sanitizeContext()));
      this.promptCount += 1;
      this.eventRows.push({ seq, at, kind: "prompt", toolName: null, toolCallId: null, status: null, durationMs: null, summary: sanitizeSummary(text) });
      this.scheduleFlush();
    } catch (error) {
      this.fail("记录提示词", error);
    }
  }

  /** 立即把积压的正文和元数据写盘；失败只记日志（不重试、不阻塞会话）。 */
  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.doFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async doFlush(): Promise<void> {
    const batch = this.pending.splice(0, this.pending.length);
    const rows = this.eventRows.splice(0, this.eventRows.length);
    try {
      if (batch.length > 0) {
        const dir = path.join(this.auditDir, this.monthDir());
        await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
        const lines = batch.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
        await fs.promises.appendFile(path.join(dir, `${this.sessionId}.jsonl.gz`), zlib.gzipSync(lines), { mode: 0o600 });
        const stat = await fs.promises.stat(path.join(dir, `${this.sessionId}.jsonl.gz`));
        this.bodyBytes = stat.size;
      }
      if (rows.length > 0) insertAuditEvents(this.db, this.sessionId, rows);
      if (batch.length > 0 || rows.length > 0) {
        updateAuditSession(this.db, this.sessionId, this.sessionUpdate());
        const now = this.now();
        const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        recomputeAuditDaily(this.db, auditDayKey(now), dayStart, dayStart + DAY_MS);
      }
    } catch (error) {
      // 按约定：记录失败就丢弃，不让审计拖垮会话。
      this.fail("落盘", error);
    }
  }

  /** 停止定时器并做最后一次落盘；幂等。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    try {
      await this.flush();
      if (this.started) updateAuditSession(this.db, this.sessionId, this.sessionUpdate());
    } catch (error) {
      this.fail("结束会话", error);
    }
  }

  private scheduleFlush(): void {
    if (this.closed || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private sanitizeContext(): SanitizeContext {
    return { toolCalls: this.toolCalls, cwd: this.cwd, staticRoots: this.staticRoots, intakeDirs: this.intakeDirs };
  }

  private sessionUpdate() {
    return {
      lastAt: this.lastAt,
      status: this.status,
      promptCount: this.promptCount,
      toolCallCount: this.toolCallCount,
      errorCount: this.errorCount,
      toolNames: [...this.toolNameSet].sort(),
      caseFiles: [...this.caseFileSet].sort(),
      bodyBytes: this.bodyBytes,
      bodyAvailable: true,
    };
  }

  /** 是否写进正文文件：流式增量太吵，只留完整事件。 */
  private keepInBody(type: string): boolean {
    return type !== "message_update" && type !== "tool_execution_update" && type !== "turn_start" && type !== "turn_end" && type !== "entry_appended";
  }

  private enqueueBody(at: number, event: unknown): number {
    const seq = this.seq;
    this.seq += 1;
    this.pending.push({ seq, at, event });
    return seq;
  }

  private applyMetadata(event: AgentEventLike, _at: number): void {
    switch (event.type) {
      case "tool_execution_end": {
        const name = String(event.toolName ?? "");
        const callId = String(event.toolCallId ?? "");
        const isError = event.isError === true;
        const durationMs = typeof event.durationMs === "number" ? event.durationMs : null;
        this.toolCallCount += 1;
        if (name) this.toolNameSet.add(name);
        if (isError && this.status !== "aborted") this.status = "error";
        if (isError) this.errorCount += 1;
        const details = isRecord(event.result) ? event.result.details : undefined;
        if (name === "erf_search_cases" && isRecord(details) && Array.isArray(details.doc_ids)) {
          for (const docId of details.doc_ids) {
            if (typeof docId === "string" && docId) this.caseFileSet.add(docId);
          }
          this.eventRows.push({
            seq: this.seq - 1,
            at: this.now().getTime(),
            kind: "tool",
            toolName: name,
            toolCallId: callId || null,
            status: isError ? "error" : "ok",
            durationMs,
            summary: isError ? sanitizeSummary(errorTextOf(event.result)) : `命中 ${String((details.doc_ids as unknown[]).length)} 个案例`,
          });
        } else {
          this.eventRows.push({
            seq: this.seq - 1,
            at: this.now().getTime(),
            kind: "tool",
            toolName: name || null,
            toolCallId: callId || null,
            status: isError ? "error" : "ok",
            durationMs,
            summary: isError ? sanitizeSummary(errorTextOf(event.result)) : toolDoneSummary(name, event.result),
          });
        }
        return;
      }
      case "message_end": {
        const message = isRecord(event.message) ? event.message : undefined;
        if (message?.role === "assistant") {
          this.eventRows.push({
            seq: this.seq - 1,
            at: this.now().getTime(),
            kind: "assistant",
            toolName: null,
            toolCallId: null,
            status: "ok",
            durationMs: null,
            summary: assistantSummary(message),
          });
        }
        return;
      }
      case "prompt_error":
        this.errorCount += 1;
        if (this.status !== "aborted") this.status = "error";
        this.eventRows.push(this.errorRow(event.errorMessage));
        return;
      case "extension_error": {
        this.errorCount += 1;
        if (this.status !== "aborted") this.status = "error";
        const error = isRecord(event.error) ? event.error : undefined;
        this.eventRows.push(this.errorRow(isRecord(error) && typeof error.message === "string" ? error.message : String(event.error ?? "扩展错误")));
        return;
      }
      case "agent_settled":
        if (event.aborted === true) this.status = "aborted";
        return;
      default:
        return;
    }
  }

  private errorRow(message: unknown): EventRowInput {
    return {
      seq: this.seq - 1,
      at: this.now().getTime(),
      kind: "error",
      toolName: null,
      toolCallId: null,
      status: "error",
      durationMs: null,
      summary: sanitizeSummary(typeof message === "string" ? message : ""),
    };
  }

  private fail(step: string, error: unknown): void {
    this.logger.error(`对话审计[${this.sessionId}] ${step}失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function textBlocksOf(result: unknown): string[] {
  if (!isRecord(result) || !Array.isArray(result.content)) return [];
  const blocks: string[] = [];
  for (const block of result.content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") blocks.push(block.text);
  }
  return blocks;
}

function errorTextOf(result: unknown): string {
  return textBlocksOf(result).join("\n");
}

function toolDoneSummary(name: string, result: unknown): string {
  const text = textBlocksOf(result).join(" ").trim();
  if (text) return sanitizeSummary(text);
  if (isRecord(result) && isRecord(result.details)) return sanitizeSummary(JSON.stringify(result.details));
  return `工具 ${name} 完成`;
}

function assistantSummary(message: Record<string, unknown>): string {
  if (!Array.isArray(message.content)) return "";
  const texts: string[] = [];
  const tools: string[] = [];
  for (const block of message.content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    if (block.type === "toolCall") {
      const name = typeof block.name === "string" ? block.name : typeof block.toolName === "string" ? String(block.toolName) : "工具";
      tools.push(name);
    }
  }
  const summary = texts.join(" ").trim();
  if (summary) return sanitizeSummary(summary);
  if (tools.length) return sanitizeSummary(`调用工具：${[...new Set(tools)].join("、")}`);
  return "";
}