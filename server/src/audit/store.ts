// 对话审计的 SQL 层（批 E）：会话行、事件行、按日聚合的写入与查询全部集中在这里。
// 正文在 gz 文件里（recorder.ts），本模块只负责元数据/聚合。

import type { ChatAuditDaily, ChatAuditEvent, ChatAuditSession, ChatAuditSessionStatus } from "@lcr/shared";
import type { Database } from "../db.ts";

export interface SessionRow {
  session_id: string;
  user_id: string;
  user_email: string;
  user_display_name: string;
  started_at: number;
  last_at: number;
  status: ChatAuditSessionStatus;
  prompt_count: number;
  tool_call_count: number;
  error_count: number;
  tool_names: string;
  case_files: string;
  body_available: number;
  body_bytes: number;
}

export function findAuditSession(db: Database, sessionId: string): SessionRow | null {
  const row = db.prepare("SELECT * FROM chat_audit_sessions WHERE session_id = ?").get(sessionId) as SessionRow | undefined;
  return row ?? null;
}

export function insertAuditSession(
  db: Database,
  input: { sessionId: string; userId: string; startedAt: number },
): void {
  // 用户行不存在时（例如已删号）也照常记录：邮箱/姓名留空，审计不依赖用户表。
  db.prepare(
    `INSERT INTO chat_audit_sessions (session_id, user_id, user_email, user_display_name, started_at, last_at, status)
     SELECT ?, ?, COALESCE((SELECT email FROM users WHERE id = ?), ''), COALESCE((SELECT display_name FROM users WHERE id = ?), ''), ?, ?, 'ok'`,
  ).run(input.sessionId, input.userId, input.userId, input.userId, input.startedAt, input.startedAt);
}

export interface SessionUpdate {
  lastAt: number;
  status: ChatAuditSessionStatus;
  promptCount: number;
  toolCallCount: number;
  errorCount: number;
  toolNames: string[];
  caseFiles: string[];
  bodyBytes: number;
  bodyAvailable: boolean;
}

export function updateAuditSession(db: Database, sessionId: string, update: SessionUpdate): void {
  db.prepare(
    `UPDATE chat_audit_sessions SET last_at = ?, status = ?, prompt_count = ?, tool_call_count = ?,
       error_count = ?, tool_names = ?, case_files = ?, body_bytes = ?, body_available = ?
     WHERE session_id = ?`,
  ).run(
    update.lastAt,
    update.status,
    update.promptCount,
    update.toolCallCount,
    update.errorCount,
    JSON.stringify(update.toolNames),
    JSON.stringify(update.caseFiles),
    update.bodyBytes,
    update.bodyAvailable ? 1 : 0,
    sessionId,
  );
}

export interface EventRowInput {
  seq: number;
  at: number;
  kind: ChatAuditEvent["kind"];
  toolName: string | null;
  toolCallId: string | null;
  status: ChatAuditEvent["status"];
  durationMs: number | null;
  summary: string;
}

export function insertAuditEvents(db: Database, sessionId: string, rows: EventRowInput[]): void {
  if (rows.length === 0) return;
  const statement = db.prepare(
    `INSERT INTO chat_audit_events (session_id, seq, at, kind, tool_name, tool_call_id, status, duration_ms, summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    statement.run(sessionId, row.seq, row.at, row.kind, row.toolName, row.toolCallId, row.status, row.durationMs, row.summary);
  }
}

export function listAuditEvents(db: Database, sessionId: string): ChatAuditEvent[] {
  const rows = db.prepare(
    `SELECT seq, at, kind, tool_name, tool_call_id, status, duration_ms, summary
     FROM chat_audit_events WHERE session_id = ? ORDER BY seq`,
  ).all(sessionId) as unknown as (Omit<ChatAuditEvent, "toolName" | "toolCallId" | "durationMs"> & {
    tool_name: string | null;
    tool_call_id: string | null;
    duration_ms: number | null;
  })[];
  return rows.map((row) => ({
    seq: row.seq,
    at: row.at,
    kind: row.kind,
    toolName: row.tool_name,
    toolCallId: row.tool_call_id,
    status: row.status,
    durationMs: row.duration_ms,
    summary: row.summary,
  }));
}

function jsonArray(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function toAuditSession(row: SessionRow): ChatAuditSession {
  return {
    sessionId: row.session_id,
    userId: row.user_id,
    userEmail: row.user_email,
    userName: row.user_display_name,
    startedAt: row.started_at,
    lastAt: row.last_at,
    status: row.status,
    promptCount: row.prompt_count,
    toolCallCount: row.tool_call_count,
    errorCount: row.error_count,
    toolNames: jsonArray(row.tool_names),
    caseFiles: jsonArray(row.case_files),
    bodyAvailable: row.body_available === 1,
    bodyBytes: row.body_bytes,
  };
}

export interface AuditSessionFilter {
  userId?: string;
  from?: number;
  to?: number;
  tool?: string;
  status?: ChatAuditSessionStatus;
  caseFile?: string;
  limit: number;
  /** keyset 游标：上一页最后一行的 (lastAt, sessionId)。 */
  before?: { lastAt: number; sessionId: string };
}

const SESSION_SELECT = `
  SELECT s.*, COALESCE(u.email, s.user_email) AS user_email, COALESCE(u.display_name, s.user_display_name) AS user_display_name
  FROM chat_audit_sessions s LEFT JOIN users u ON u.id = s.user_id`;

export function listAuditSessions(db: Database, filter: AuditSessionFilter): SessionRow[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (filter.userId !== undefined) {
    where.push("s.user_id = ?");
    params.push(filter.userId);
  }
  if (filter.from !== undefined) {
    where.push("s.started_at >= ?");
    params.push(filter.from);
  }
  if (filter.to !== undefined) {
    where.push("s.started_at <= ?");
    params.push(filter.to);
  }
  if (filter.tool !== undefined && filter.tool !== "") {
    where.push("EXISTS (SELECT 1 FROM json_each(s.tool_names) WHERE json_each.value = ?)");
    params.push(filter.tool);
  }
  if (filter.caseFile !== undefined && filter.caseFile !== "") {
    where.push("EXISTS (SELECT 1 FROM json_each(s.case_files) WHERE json_each.value = ?)");
    params.push(filter.caseFile);
  }
  if (filter.status !== undefined) {
    where.push("s.status = ?");
    params.push(filter.status);
  }
  if (filter.before) {
    where.push("(s.last_at < ? OR (s.last_at = ? AND s.session_id < ?))");
    params.push(filter.before.lastAt, filter.before.lastAt, filter.before.sessionId);
  }
  params.push(filter.limit + 1);
  return db.prepare(
    `${SESSION_SELECT} WHERE ${where.length ? where.join(" AND ") : "1=1"} ORDER BY s.last_at DESC, s.session_id DESC LIMIT ?`,
  ).all(...params) as unknown as SessionRow[];
}

export function purgeAuditSessionBodies(db: Database, sessionIds: string[]): void {
  if (sessionIds.length === 0) return;
  const statement = db.prepare("UPDATE chat_audit_sessions SET body_available = 0, body_bytes = 0 WHERE session_id = ?");
  for (const sessionId of sessionIds) statement.run(sessionId);
}

export function setAuditPurgeAt(db: Database, at: number): void {
  db.prepare("INSERT INTO settings (key, value) VALUES ('chat_audit.last_purge_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(String(at));
}

export function getAuditPurgeAt(db: Database): number | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'chat_audit.last_purge_at'").get() as { value: string } | undefined;
  if (!row) return null;
  const value = Number(row.value);
  return Number.isFinite(value) ? value : null;
}

/** 重算某一天的聚合行（可重复执行，等价于重建）。 */
export function recomputeAuditDaily(db: Database, day: string, dayStart: number, dayEnd: number): void {
  const session = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(body_bytes), 0) AS bytes, COUNT(DISTINCT user_id) AS users FROM chat_audit_sessions WHERE started_at >= ? AND started_at < ?")
    .get(dayStart, dayEnd) as { n: number; bytes: number; users: number };
  const counts = db.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN kind = 'prompt' THEN 1 ELSE 0 END), 0) AS prompts,
       COALESCE(SUM(CASE WHEN kind IN ('tool', 'score') THEN 1 ELSE 0 END), 0) AS tools,
       COALESCE(SUM(CASE WHEN kind = 'error' THEN 1 ELSE 0 END), 0) AS errors
     FROM chat_audit_events WHERE at >= ? AND at < ?`,
  ).get(dayStart, dayEnd) as { prompts: number; tools: number; errors: number };
  const row: ChatAuditDaily = {
    day,
    sessions: session.n,
    prompts: counts.prompts,
    toolCalls: counts.tools,
    errors: counts.errors,
    activeUsers: session.users,
    bodyBytes: session.bytes,
  };
  db.prepare(
    `INSERT INTO chat_audit_daily (day, sessions, prompts, tool_calls, errors, active_users, body_bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(day) DO UPDATE SET sessions = excluded.sessions, prompts = excluded.prompts, tool_calls = excluded.tool_calls,
       errors = excluded.errors, active_users = excluded.active_users, body_bytes = excluded.body_bytes`,
  ).run(row.day, row.sessions, row.prompts, row.toolCalls, row.errors, row.activeUsers, row.bodyBytes);
}

export function listAuditDaily(db: Database, fromDay: string): ChatAuditDaily[] {
  return db.prepare("SELECT * FROM chat_audit_daily WHERE day >= ? ORDER BY day ASC").all(fromDay) as unknown as ChatAuditDaily[];
}

export function totalAuditBodyBytes(db: Database): number {
  const row = db.prepare("SELECT COALESCE(SUM(body_bytes), 0) AS n FROM chat_audit_sessions").get() as { n: number };
  return row.n;
}
