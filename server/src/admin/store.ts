import type {
  AdminAuditEvent,
  AdminInvite,
  AdminUser,
  AuditCategory,
  AuditPerson,
  InviteStatus,
} from "@lcr/shared";
import type { Database } from "../db.ts";

// 管理后台用到的查询。账号的增删改仍走 auth/store.ts，这里只多了列表、统计和作废邀请码。

interface AdminUserRow {
  id: string;
  email: string;
  display_name: string;
  role: AdminUser["role"];
  status: AdminUser["status"];
  invite_id: string | null;
  invite_note: string | null;
  created_at: number;
  last_login_at: number | null;
  last_seen_at: number | null;
  active_sessions: number;
}

const ADMIN_USER_SELECT = `
  SELECT u.id, u.email, u.display_name, u.role, u.status, u.invite_id, i.note AS invite_note,
    u.created_at, u.last_login_at,
    (SELECT MAX(s.last_seen_at) FROM auth_sessions s WHERE s.user_id = u.id AND s.expires_at > :now) AS last_seen_at,
    (SELECT COUNT(*) FROM auth_sessions s WHERE s.user_id = u.id AND s.expires_at > :now) AS active_sessions
  FROM users u LEFT JOIN invites i ON i.id = u.invite_id`;

function toAdminUser(row: AdminUserRow): AdminUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    lastSeenAt: row.last_seen_at,
    activeSessions: Number(row.active_sessions),
    inviteNote: row.invite_note,
    viaInvite: row.invite_id !== null,
  };
}

/** 待审核的排最前，其余按注册时间从新到旧。 */
export function listAdminUsers(db: Database): AdminUser[] {
  const rows = db.prepare(`${ADMIN_USER_SELECT}
    ORDER BY CASE u.status WHEN 'pending' THEN 0 ELSE 1 END, u.created_at DESC`)
    .all({ now: Date.now() }) as unknown as AdminUserRow[];
  return rows.map(toAdminUser);
}

export function getAdminUser(db: Database, id: string): AdminUser | undefined {
  const row = db.prepare(`${ADMIN_USER_SELECT} WHERE u.id = :id`).get({ now: Date.now(), id }) as AdminUserRow | undefined;
  return row && toAdminUser(row);
}

// ---- 邀请码 ----

interface InviteListRow {
  id: string;
  note: string | null;
  created_by: string | null;
  creator_name: string | null;
  created_at: number;
  expires_at: number | null;
  max_uses: number;
  used_count: number;
  revoked_at: number | null;
}

function inviteStatus(row: InviteListRow, now: number): InviteStatus {
  if (row.revoked_at) return "revoked";
  if (row.used_count >= row.max_uses) return "used_up";
  if (row.expires_at && row.expires_at <= now) return "expired";
  return "active";
}

const INVITE_SELECT = `
  SELECT i.id, i.note, i.created_by, c.display_name AS creator_name, i.created_at, i.expires_at,
    i.max_uses, i.used_count, i.revoked_at
  FROM invites i LEFT JOIN users c ON c.id = i.created_by`;

function toAdminInvites(db: Database, rows: InviteListRow[]): AdminInvite[] {
  const now = Date.now();
  const usedBy = db.prepare("SELECT id, email, display_name FROM users WHERE invite_id = ? ORDER BY created_at");
  return rows.map((row) => ({
    id: row.id,
    note: row.note,
    status: inviteStatus(row, now),
    createdAt: row.created_at,
    createdBy: row.created_by && row.creator_name ? { id: row.created_by, displayName: row.creator_name } : null,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    usedBy: (usedBy.all(row.id) as { id: string; email: string; display_name: string }[])
      .map((user) => ({ id: user.id, email: user.email, displayName: user.display_name })),
  }));
}

export function listAdminInvites(db: Database): AdminInvite[] {
  const rows = db.prepare(`${INVITE_SELECT} ORDER BY i.created_at DESC LIMIT 500`).all() as unknown as InviteListRow[];
  return toAdminInvites(db, rows);
}

export function getAdminInvite(db: Database, id: string): AdminInvite | undefined {
  const row = db.prepare(`${INVITE_SELECT} WHERE i.id = ?`).get(id) as InviteListRow | undefined;
  return row && toAdminInvites(db, [row])[0];
}

export function countActiveInvites(db: Database): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM invites
    WHERE revoked_at IS NULL AND used_count < max_uses AND (expires_at IS NULL OR expires_at > ?)`).get(Date.now()) as { n: number };
  return Number(row.n);
}

/** 已作废的不重复处理，返回是否真的改了。 */
export function revokeInvite(db: Database, id: string): boolean {
  const result = db.prepare("UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(Date.now(), id);
  return Number(result.changes) > 0;
}

// ---- 审计 ----

interface AuditRow {
  id: number;
  at: number;
  type: string;
  actor_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  user_id: string | null;
  user_name: string | null;
  user_email: string | null;
  ip: string | null;
  detail: string | null;
}

function person(id: string | null, name: string | null, email: string | null): AuditPerson | null {
  return id && name !== null && email !== null ? { id, displayName: name, email } : null;
}

function parseDetail(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface AuditQuery {
  /** 只要 id 小于它的记录，用来翻页。 */
  before?: number;
  category?: AuditCategory;
  /** 作为操作者或被操作者出现过的账号。 */
  userId?: string;
  limit: number;
}

export function listAuditEvents(db: Database, query: AuditQuery): { events: AdminAuditEvent[]; nextBefore: number | null } {
  const where: string[] = [];
  const params: Record<string, string | number> = { limit: query.limit + 1 };
  if (query.before) {
    where.push("e.id < :before");
    params.before = query.before;
  }
  if (query.category) {
    // type 的前缀就是类别，例如 auth.login、admin.create_invite。
    where.push("e.type LIKE :prefix");
    params.prefix = `${query.category}.%`;
  }
  if (query.userId) {
    where.push("(e.user_id = :userId OR e.actor_id = :userId)");
    params.userId = query.userId;
  }
  const rows = db.prepare(`
    SELECT e.id, e.at, e.type, e.actor_id, a.display_name AS actor_name, a.email AS actor_email,
      e.user_id, u.display_name AS user_name, u.email AS user_email, e.ip, e.detail
    FROM audit_events e
    LEFT JOIN users a ON a.id = e.actor_id
    LEFT JOIN users u ON u.id = e.user_id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY e.id DESC LIMIT :limit`).all(params) as unknown as AuditRow[];
  const page = rows.slice(0, query.limit);
  return {
    events: page.map((row) => ({
      id: row.id,
      at: row.at,
      type: row.type,
      actor: person(row.actor_id, row.actor_name, row.actor_email),
      user: person(row.user_id, row.user_name, row.user_email),
      userId: row.user_id,
      ip: row.ip,
      detail: parseDetail(row.detail),
    })),
    nextBefore: rows.length > query.limit ? page[page.length - 1].id : null,
  };
}

// ---- 概览 ----

export function userCounts(db: Database) {
  const row = db.prepare(`SELECT COUNT(*) AS total,
      SUM(status = 'active') AS active, SUM(status = 'pending') AS pending, SUM(status = 'disabled') AS disabled,
      SUM(role = 'admin' AND status = 'active') AS admins
    FROM users`).get() as Record<string, number | null>;
  return {
    total: Number(row.total ?? 0),
    active: Number(row.active ?? 0),
    pending: Number(row.pending ?? 0),
    disabled: Number(row.disabled ?? 0),
    admins: Number(row.admins ?? 0),
  };
}

export function countUsersActiveSince(db: Database, since: number): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM users WHERE last_login_at >= ?").get(since) as { n: number };
  return Number(row.n);
}

export function countEventsSince(db: Database, type: string, since: number): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE type = ? AND at >= ?").get(type, since) as { n: number };
  return Number(row.n);
}
