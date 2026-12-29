// 对话审计（批 E）：管理员查看完整对话与工具过程的接口类型。仅 /api/admin/chat-audit/* 使用，普通用户接口不会返回这些。
// 三层存储：元数据（SQLite，长期）→ 正文（系统目录下 gz 文件，保留 180 天）→ 聚合（按日，长期）。

export type ChatAuditSessionStatus = "ok" | "error" | "aborted";

/** 一个会话的汇总行（SQLite chat_audit_sessions）。 */
export interface ChatAuditSession {
  sessionId: string;
  userId: string;
  userEmail: string;
  userName: string;
  startedAt: number;
  lastAt: number;
  status: ChatAuditSessionStatus;
  promptCount: number;
  toolCallCount: number;
  errorCount: number;
  /** 本会话用过的工具名，去重。 */
  toolNames: string[];
  /** erf_search_cases 命中过的案例 doc_id，去重。 */
  caseFiles: string[];
  /** 正文是否还在（超过保留期会被清掉，元数据保留）。 */
  bodyAvailable: boolean;
  bodyBytes: number;
}

/** 一条事件的元数据（SQLite chat_audit_events），不含正文。 */
export interface ChatAuditEvent {
  seq: number;
  at: number;
  kind: "prompt" | "assistant" | "tool" | "error" | "other";
  toolName: string | null;
  toolCallId: string | null;
  status: "ok" | "error" | null;
  durationMs: number | null;
  /** 供列表展示的一句话摘要（已脱敏，限长）。 */
  summary: string;
}

export interface ChatAuditListQuery {
  userId?: string;
  /** 毫秒时间戳，闭区间。 */
  from?: number;
  to?: number;
  tool?: string;
  status?: ChatAuditSessionStatus;
  /** 命中过某个案例 doc_id。 */
  caseFile?: string;
  limit?: number;
  /** 上一页返回的 nextCursor。 */
  cursor?: string;
}

/** GET /api/admin/chat-audit/sessions */
export interface ChatAuditListResponse {
  items: ChatAuditSession[];
  nextCursor: string | null;
}

/** GET /api/admin/chat-audit/sessions/:id */
export interface ChatAuditSessionResponse {
  session: ChatAuditSession;
  events: ChatAuditEvent[];
}

/** 正文里的一条记录：脱敏后的原始会话事件（含思考、工具参数和结果）。 */
export interface ChatAuditBodyEntry {
  seq: number;
  at: number;
  /** 脱敏后的事件 JSON，结构跟 Pi 会话事件一致。 */
  event: unknown;
}

/** GET /api/admin/chat-audit/sessions/:id/body?offset=&limit=；正文已过期时返回 410。 */
export interface ChatAuditBodyResponse {
  entries: ChatAuditBodyEntry[];
  total: number;
  nextOffset: number | null;
}

/** 按日聚合（SQLite chat_audit_daily），长期保留。 */
export interface ChatAuditDaily {
  day: string;
  sessions: number;
  prompts: number;
  toolCalls: number;
  errors: number;
  activeUsers: number;
  bodyBytes: number;
}

/** GET /api/admin/chat-audit/stats?days=30 */
export interface ChatAuditStatsResponse {
  daily: ChatAuditDaily[];
  totalBodyBytes: number;
  retentionDays: number;
  /** 最近一次清理正文的时间，没清过为 null。 */
  lastPurgeAt: number | null;
}

export type ChatAuditErrorCode = "chat_audit_not_found" | "chat_audit_body_expired";
