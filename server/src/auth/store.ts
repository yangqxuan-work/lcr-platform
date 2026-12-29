import { effectiveEmailDomains, type PublicUser, type RegistrationMode, type UserRole, type UserStatus } from "@lcr/shared";
import type { Database } from "../db.ts";
import { randomId, randomInviteCode, randomToken, sha256 } from "./crypto.ts";

// 账号相关的全部 SQL 集中在这里，路由和命令行只调用这些函数。

export interface UserRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  role: UserRole;
  status: UserStatus;
  invite_id: string | null;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
  /** 看完或跳过快速开始引导的时间。 */
  onboarded_at: number | null;
}

export interface RegistrationSettings {
  registrationMode: RegistrationMode;
  allowedEmailDomains: string[];
  requireApproval: boolean;
}

const DEFAULT_SETTINGS: RegistrationSettings = {
  registrationMode: "invite",
  allowedEmailDomains: [],
  requireApproval: true,
};

export function toPublicUser(row: UserRow): PublicUser {
  return { id: row.id, email: row.email, displayName: row.display_name, role: row.role, status: row.status };
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function findUserByEmail(db: Database, email: string): UserRow | undefined {
  return db.prepare("SELECT * FROM users WHERE email = ?").get(normalizeEmail(email)) as UserRow | undefined;
}

export function findUserById(db: Database, id: string): UserRow | undefined {
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
}

export function listUsers(db: Database): UserRow[] {
  return db.prepare("SELECT * FROM users ORDER BY created_at").all() as unknown as UserRow[];
}

export function insertUser(db: Database, input: {
  email: string;
  displayName: string;
  passwordHash: string;
  role: UserRole;
  status: UserStatus;
  inviteId?: string | null;
}): UserRow {
  const now = Date.now();
  const id = randomId("u");
  db.prepare(`INSERT INTO users (id, email, display_name, password_hash, role, status, invite_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, normalizeEmail(input.email), input.displayName, input.passwordHash, input.role, input.status, input.inviteId ?? null, now, now);
  return findUserById(db, id)!;
}

/** 停用或改为待审核时，同时删掉该用户的全部会话，立即生效。 */
export function setUserStatus(db: Database, id: string, status: UserStatus): void {
  db.prepare("UPDATE users SET status = ?, updated_at = ? WHERE id = ?").run(status, Date.now(), id);
  if (status !== "active") deleteUserSessions(db, id);
}

export function setUserRole(db: Database, id: string, role: UserRole): void {
  db.prepare("UPDATE users SET role = ?, updated_at = ? WHERE id = ?").run(role, Date.now(), id);
}

export function setUserPassword(db: Database, id: string, passwordHash: string): void {
  db.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(passwordHash, Date.now(), id);
  deleteUserSessions(db, id);
}

export function touchLogin(db: Database, id: string): void {
  db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(Date.now(), id);
}

// ---- 会话 ----

export function createSession(db: Database, userId: string, ttlMs: number, meta: { ip?: string; userAgent?: string }): string {
  const token = randomToken();
  const now = Date.now();
  db.prepare(`INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, last_seen_at, ip, user_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(sha256(token), userId, now, now + ttlMs, now, meta.ip ?? null, meta.userAgent?.slice(0, 300) ?? null);
  return token;
}

/** 有效会话返回用户；快过期时顺延，返回 renewed=true 让调用方重发 Cookie。 */
export function resolveSession(db: Database, token: string, ttlMs: number): { user: UserRow; renewed: boolean } | null {
  const tokenHash = sha256(token);
  const row = db.prepare("SELECT user_id, expires_at FROM auth_sessions WHERE token_hash = ?")
    .get(tokenHash) as { user_id: string; expires_at: number } | undefined;
  const now = Date.now();
  if (!row) return null;
  if (row.expires_at <= now) {
    db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  const user = findUserById(db, row.user_id);
  if (!user || user.status !== "active") return null;
  const renewed = row.expires_at - now < ttlMs / 2;
  db.prepare("UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?")
    .run(now, renewed ? now + ttlMs : row.expires_at, tokenHash);
  return { user, renewed };
}

export function deleteSession(db: Database, token: string): void {
  db.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").run(sha256(token));
}

export function deleteUserSessions(db: Database, userId: string): void {
  db.prepare("DELETE FROM auth_sessions WHERE user_id = ?").run(userId);
}

export function purgeExpiredSessions(db: Database): void {
  db.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").run(Date.now());
}

// ---- 邀请码 ----

interface InviteRow {
  id: string;
  expires_at: number | null;
  max_uses: number;
  used_count: number;
  revoked_at: number | null;
}

/** 返回明文邀请码，只在创建时出现一次。 */
export function createInvite(db: Database, input: {
  createdBy?: string | null;
  note?: string;
  maxUses?: number;
  expiresInMs?: number;
}): { id: string; code: string } {
  const id = randomId("inv");
  const code = randomInviteCode();
  const now = Date.now();
  db.prepare(`INSERT INTO invites (id, code_hash, note, created_by, created_at, expires_at, max_uses)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, sha256(code), input.note ?? null, input.createdBy ?? null, now,
      input.expiresInMs ? now + input.expiresInMs : null, input.maxUses ?? 1);
  return { id, code };
}

/** 校验并占用一次邀请码；无效返回 null。调用方需在同一事务里创建用户。 */
export function consumeInvite(db: Database, normalizedCode: string): string | null {
  const invite = db.prepare("SELECT id, expires_at, max_uses, used_count, revoked_at FROM invites WHERE code_hash = ?")
    .get(sha256(normalizedCode)) as InviteRow | undefined;
  if (!invite || invite.revoked_at) return null;
  if (invite.expires_at && invite.expires_at <= Date.now()) return null;
  if (invite.used_count >= invite.max_uses) return null;
  db.prepare("UPDATE invites SET used_count = used_count + 1 WHERE id = ?").run(invite.id);
  return invite.id;
}

// ---- 注册策略 ----

export function getRegistrationSettings(db: Database): RegistrationSettings {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'registration'").get() as { value: string } | undefined;
  const stored = { ...DEFAULT_SETTINGS, ...(row ? (JSON.parse(row.value) as Partial<RegistrationSettings>) : {}) };
  return { ...stored, allowedEmailDomains: effectiveEmailDomains(stored.allowedEmailDomains) };
}

export function saveRegistrationSettings(db: Database, settings: RegistrationSettings): void {
  db.prepare(`INSERT INTO settings (key, value) VALUES ('registration', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify(settings));
}

// ---- 审计 ----

/** detail 里不要放密码、Key、令牌和对话正文。 */
export function audit(db: Database, event: {
  type: string;
  actorId?: string | null;
  userId?: string | null;
  ip?: string | null;
  detail?: Record<string, unknown>;
}): void {
  db.prepare("INSERT INTO audit_events (at, type, actor_id, user_id, ip, detail) VALUES (?, ?, ?, ?, ?, ?)")
    .run(Date.now(), event.type, event.actorId ?? null, event.userId ?? null, event.ip ?? null,
      event.detail ? JSON.stringify(event.detail) : null);
}

/** node:sqlite 没有事务帮助函数，这里补一个。 */
export function transaction<T>(db: Database, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
