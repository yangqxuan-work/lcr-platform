import type {
  AdminFeedbackItem,
  AdminFeedbackMessage,
  FeedbackFileInfo,
  FeedbackMessage,
  FeedbackStatus,
  UserFeedbackDetailItem,
  UserFeedbackItem,
} from "@lcr/shared";
import type { Database } from "../db.ts";
import { randomId } from "../auth/crypto.ts";
import { transaction } from "../auth/store.ts";
import { summarizeFeedback } from "./validate.ts";

// 用户反馈的 SQL 集中在这里，路由只调用这些函数。

export interface FeedbackFileRow {
  id: string;
  feedback_id: string;
  stored_name: string;
  display_name: string;
  size: number;
  mime: string;
}

export interface NewFeedbackFile {
  /** 磁盘上的随机存储名（不含目录）。 */
  storedName: string;
  displayName: string;
  size: number;
  mime: string;
}

interface FeedbackRow {
  id: string;
  user_id: string;
  created_at: number;
  body: string;
  status: FeedbackStatus;
  handled_at: number | null;
  handled_by: string | null;
  attachment_count: number;
  attachment_bytes: number;
  user_read_at: number | null;
}

/** 用户列表/详情查询的行：带对话消息数和未读标记。 */
interface UserFeedbackRow extends FeedbackRow {
  message_count: number;
  /** EXISTS 子查询的结果：0/1。 */
  unread: number;
}

interface FeedbackMessageRow {
  id: string;
  feedback_id: string;
  author_kind: "admin" | "user";
  author_id: string | null;
  body: string;
  created_at: number;
}

const FILE_SELECT = "SELECT id, feedback_id, stored_name, display_name, size, mime FROM feedback_files";

function filesOf(db: Database, feedbackId: string): FeedbackFileInfo[] {
  const rows = db.prepare(`${FILE_SELECT} WHERE feedback_id = ? ORDER BY rowid`).all(feedbackId) as unknown as FeedbackFileRow[];
  return rows.map((row) => ({ id: row.id, displayName: row.display_name, size: row.size, mime: row.mime }));
}

// 未读 = 存在时间晚于 user_read_at（没看过就算 0）的管理员回复。
const USER_UNREAD_SQL = "EXISTS(SELECT 1 FROM feedback_messages m WHERE m.feedback_id = f.id AND m.author_kind = 'admin' AND m.created_at > COALESCE(f.user_read_at, 0))";

const USER_SELECT = `
  SELECT f.*,
    (SELECT COUNT(*) FROM feedback_messages m WHERE m.feedback_id = f.id) AS message_count,
    ${USER_UNREAD_SQL} AS unread
  FROM feedback f`;

function toUserItem(row: UserFeedbackRow): UserFeedbackItem {
  return {
    id: row.id,
    createdAt: row.created_at,
    summary: summarizeFeedback(row.body),
    status: row.status,
    attachmentCount: row.attachment_count,
    messageCount: row.message_count,
    unread: row.unread === 1,
  };
}

/** 用户端详情 = 列表字段 + 正文 + 对话消息。 */
export function toUserDetailItem(row: UserFeedbackRow, messages: FeedbackMessage[]): UserFeedbackDetailItem {
  return { ...toUserItem(row), body: row.body, messages };
}

function insertFiles(db: Database, feedbackId: string, files: NewFeedbackFile[]): void {
  const insert = db.prepare("INSERT INTO feedback_files (id, feedback_id, stored_name, display_name, size, mime) VALUES (?, ?, ?, ?, ?, ?)");
  for (const file of files) {
    insert.run(randomId("ff"), feedbackId, file.storedName, file.displayName, file.size, file.mime);
  }
}

/** 反馈和附件要在同一个事务里落库：任何一个插入失败都回滚。 */
export function createFeedback(db: Database, input: { id: string; userId: string; body: string; files: NewFeedbackFile[] }): void {
  const bytes = input.files.reduce((sum, file) => sum + file.size, 0);
  transaction(db, () => {
    db.prepare("INSERT INTO feedback (id, user_id, created_at, body, status, attachment_count, attachment_bytes) VALUES (?, ?, ?, ?, 'new', ?, ?)")
      .run(input.id, input.userId, Date.now(), input.body, input.files.length, bytes);
    insertFiles(db, input.id, input.files);
  });
}

export function listUserFeedback(db: Database, userId: string, limit = 200): { items: UserFeedbackItem[]; unreadCount: number } {
  const rows = db.prepare(`${USER_SELECT} WHERE f.user_id = ? ORDER BY f.created_at DESC, f.id DESC LIMIT ?`)
    .all(userId, limit) as unknown as UserFeedbackRow[];
  // 未读总数单独数一遍：列表有 200 条上限，红点不该跟着截断。
  const unread = db.prepare(`SELECT COUNT(*) AS n FROM feedback f WHERE f.user_id = ? AND ${USER_UNREAD_SQL}`).get(userId) as { n: number };
  return { items: rows.map(toUserItem), unreadCount: unread.n };
}

/** 取一条反馈的详情行；不是这个用户的反馈一律当不存在（返回 undefined → 路由 404）。 */
export function getUserFeedback(db: Database, id: string, userId: string): UserFeedbackRow | undefined {
  return db.prepare(`${USER_SELECT} WHERE f.id = ? AND f.user_id = ?`).get(id, userId) as UserFeedbackRow | undefined;
}

/** 最近一小时的提交时间（含），用来做每小时的条数限制。 */
export function recentFeedbackTimes(db: Database, userId: string, sinceMs: number, limit: number): number[] {
  const rows = db.prepare("SELECT created_at FROM feedback WHERE user_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT ?")
    .all(userId, sinceMs, limit) as unknown as { created_at: number }[];
  return rows.map((row) => row.created_at);
}

export function getCreatedFeedback(db: Database, id: string): CreatedFeedbackRow | undefined {
  return db.prepare("SELECT * FROM feedback WHERE id = ?").get(id) as CreatedFeedbackRow | undefined;
}

export interface CreatedFeedbackRow {
  id: string;
  user_id: string;
  created_at: number;
  body: string;
  status: FeedbackStatus;
  attachment_count: number;
  attachment_bytes: number;
}

// ---- 反馈对话（feedback_messages）----

function toMessage(row: FeedbackMessageRow): FeedbackMessage {
  return { id: row.id, authorKind: row.author_kind, body: row.body, createdAt: row.created_at };
}

/** 用户端看的对话：不带作者姓名（管理员显示为「管理员」）。 */
export function listFeedbackMessages(db: Database, feedbackId: string): FeedbackMessage[] {
  const rows = db.prepare("SELECT * FROM feedback_messages WHERE feedback_id = ? ORDER BY created_at, id")
    .all(feedbackId) as unknown as FeedbackMessageRow[];
  return rows.map(toMessage);
}

/** 管理端看的对话：带作者姓名（author_id 有外键，LEFT JOIN 兜底）。 */
export function listAdminFeedbackMessages(db: Database, feedbackId: string): AdminFeedbackMessage[] {
  const rows = db.prepare(`
    SELECT m.id, m.feedback_id, m.author_kind, m.author_id, m.body, m.created_at, COALESCE(u.display_name, '') AS author_name
    FROM feedback_messages m
    LEFT JOIN users u ON u.id = m.author_id
    WHERE m.feedback_id = ? ORDER BY m.created_at, m.id`).all(feedbackId) as unknown as (FeedbackMessageRow & { author_name: string })[];
  return rows.map((row) => ({ ...toMessage(row), authorName: row.author_name }));
}

/** 对话消息条数，用来做 100 条上限。 */
export function countFeedbackMessages(db: Database, feedbackId: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM feedback_messages WHERE feedback_id = ?").get(feedbackId) as { n: number };
  return row.n;
}

/**
 * 追加一条回复，并同步反馈状态：管理员回 → 已处理（记处理人），用户回 → 回到未处理（清掉处理信息）。
 * 两条语句放一个事务里，避免出现「消息加上了但状态没变」。
 */
export function insertFeedbackMessage(db: Database, input: { id: string; feedbackId: string; authorKind: "admin" | "user"; authorId: string | null; body: string }): void {
  transaction(db, () => {
    const now = Date.now();
    db.prepare("INSERT INTO feedback_messages (id, feedback_id, author_kind, author_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(input.id, input.feedbackId, input.authorKind, input.authorId, input.body, now);
    if (input.authorKind === "admin") {
      db.prepare("UPDATE feedback SET status = 'handled', handled_at = ?, handled_by = ? WHERE id = ?")
        .run(now, input.authorId, input.feedbackId);
    } else {
      db.prepare("UPDATE feedback SET status = 'new', handled_at = NULL, handled_by = NULL WHERE id = ?")
        .run(input.feedbackId);
    }
  });
}

/** 用户打开对话详情时标成已读；之后管理员的新回复才算未读。 */
export function markFeedbackRead(db: Database, feedbackId: string, at: number): void {
  db.prepare("UPDATE feedback SET user_read_at = ? WHERE id = ?").run(at, feedbackId);
}

// ---- 管理后台 ----

const ADMIN_SELECT = `
  SELECT f.id, f.user_id, f.created_at, f.body, f.status, f.handled_at, f.handled_by,
         f.attachment_count, f.attachment_bytes, u.display_name, u.email,
         h.display_name AS handled_by_name
  FROM feedback f
  JOIN users u ON u.id = f.user_id
  LEFT JOIN users h ON h.id = f.handled_by`;

type AdminRow = FeedbackRow & { display_name: string; email: string; handled_by_name: string | null };

function toAdminItem(db: Database, row: AdminRow): AdminFeedbackItem {
  return {
    id: row.id,
    createdAt: row.created_at,
    status: row.status,
    handledAt: row.handled_at,
    handledBy: row.handled_by ? { id: row.handled_by, displayName: row.handled_by_name ?? "" } : null,
    user: { id: row.user_id, displayName: row.display_name, email: row.email },
    body: row.body,
    attachments: filesOf(db, row.id),
    messages: listAdminFeedbackMessages(db, row.id),
  };
}

export interface AdminFeedbackQuery {
  status?: FeedbackStatus;
  /** 上一页最后一条的 id；不存在时当没有传。 */
  cursor?: string;
  limit: number;
}

export function listAdminFeedback(db: Database, query: AdminFeedbackQuery): { items: AdminFeedbackItem[]; nextCursor: string | null } {
  const where: string[] = [];
  const params: Record<string, string | number> = { limit: query.limit + 1 };
  if (query.status) {
    where.push("f.status = :status");
    params.status = query.status;
  }
  if (query.cursor) {
    // 按创建时间倒序翻页，同一时间用 id 排；cursor 不存在时当没有传。
    const row = db.prepare("SELECT created_at FROM feedback WHERE id = ?").get(query.cursor) as { created_at: number } | undefined;
    if (row) {
      params.cursorAt = row.created_at;
      params.cursorId = query.cursor;
      where.push("(f.created_at < :cursorAt OR (f.created_at = :cursorAt AND f.id < :cursorId))");
    }
  }
  const rows = db.prepare(`${ADMIN_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY f.created_at DESC, f.id DESC LIMIT :limit`)
    .all(params) as unknown as AdminRow[];
  const page = rows.slice(0, query.limit);
  return {
    items: page.map((row) => toAdminItem(db, row)),
    nextCursor: rows.length > query.limit ? page[page.length - 1].id : null,
  };
}

export function getAdminFeedback(db: Database, id: string): AdminFeedbackItem | undefined {
  const row = db.prepare(`${ADMIN_SELECT} WHERE f.id = ?`).get(id) as AdminRow | undefined;
  return row && toAdminItem(db, row);
}

/** 改状态：handled 记录处理人，new 清掉处理信息。返回是否真的改了。 */
export function setFeedbackStatus(db: Database, id: string, status: FeedbackStatus, actorId: string): boolean {
  const handledAt = status === "handled" ? Date.now() : null;
  const handledBy = status === "handled" ? actorId : null;
  const result = db.prepare("UPDATE feedback SET status = ?, handled_at = ?, handled_by = ? WHERE id = ?")
    .run(status, handledAt, handledBy, id);
  return Number(result.changes) > 0;
}

/** 删掉反馈（附件表通过外键级联删）。 */
export function deleteFeedback(db: Database, id: string): boolean {
  const result = db.prepare("DELETE FROM feedback WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

/** 取一个反馈的附件记录；stored_name 是服务器上的随机文件名，只来自数据库。 */
export function getFeedbackFile(db: Database, feedbackId: string, fileId: string): FeedbackFileRow | undefined {
  return db.prepare(`${FILE_SELECT} WHERE feedback_id = ? AND id = ?`).get(feedbackId, fileId) as FeedbackFileRow | undefined;
}