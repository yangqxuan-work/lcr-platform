// 管理后台接口（/api/admin/*）的类型。只有 admin 角色能调用，后端按角色校验。
import type { AuthConfig, PublicUser, UserRole, UserStatus } from "./index.ts";

export interface AdminUser extends PublicUser {
  createdAt: number;
  lastLoginAt: number | null;
  /** 最近一次有请求的时间，取自未过期的会话。 */
  lastSeenAt: number | null;
  /** 当前未过期的登录会话数。 */
  activeSessions: number;
  /** 注册时用的邀请码的备注；自助注册或命令行创建为 null。 */
  inviteNote: string | null;
  viaInvite: boolean;
}

export interface AdminUsersResponse {
  users: AdminUser[];
}

export interface AdminUserResponse {
  user: AdminUser;
}

export interface SetUserStatusRequest {
  status: Exclude<UserStatus, "pending">;
}

export interface SetUserRoleRequest {
  role: UserRole;
}

/** 重置密码：后端生成临时密码，只在这一次返回。 */
export interface ResetPasswordResponse {
  user: AdminUser;
  temporaryPassword: string;
}

export type InviteStatus = "active" | "used_up" | "expired" | "revoked";

export interface AdminInvite {
  id: string;
  note: string | null;
  status: InviteStatus;
  createdAt: number;
  createdBy: { id: string; displayName: string } | null;
  expiresAt: number | null;
  revokedAt: number | null;
  maxUses: number;
  usedCount: number;
  /** 用这个邀请码注册的账号。 */
  usedBy: { id: string; email: string; displayName: string }[];
}

export interface AdminInvitesResponse {
  invites: AdminInvite[];
}

export const INVITE_MAX_USES = 50;
export const INVITE_MAX_DAYS = 90;
export const INVITE_NOTE_MAX_LENGTH = 60;

export interface CreateInviteRequest {
  note?: string;
  maxUses: number;
  expiresInDays: number;
}

/** code 是明文邀请码，只在创建时返回这一次，库里只存哈希。 */
export interface CreateInviteResponse {
  invite: AdminInvite;
  code: string;
}

export interface AdminInviteResponse {
  invite: AdminInvite;
}

export type RegistrationSettingsRequest = AuthConfig;

export interface RegistrationSettingsResponse {
  settings: AuthConfig;
}

export const MAX_EMAIL_DOMAINS = 20;

export interface AuditPerson {
  id: string;
  displayName: string;
  email: string;
}

export interface AdminAuditEvent {
  id: number;
  at: number;
  type: string;
  /** 谁做的；为 null 时是系统或命令行。 */
  actor: AuditPerson | null;
  /** 被操作的账号；账号已不存在时只有 id。 */
  user: AuditPerson | null;
  userId: string | null;
  ip: string | null;
  detail: Record<string, unknown> | null;
}

/** 审计按类别筛选，对应 type 的前缀。 */
export type AuditCategory = "auth" | "user" | "admin" | "cli" | "feedback" | "mcp";

export interface AdminAuditResponse {
  events: AdminAuditEvent[];
  /** 还有更早的记录时，下一页传 before=nextBefore。 */
  nextBefore: number | null;
}

export interface AdminOverview {
  users: { total: number; active: number; pending: number; disabled: number; admins: number };
  /** 近 7 天登录过的人数。 */
  activeUsers7d: number;
  /** 近 24 小时登录失败次数。 */
  failedLogins24h: number;
  activeInvites: number;
  registration: AuthConfig;
  pendingUsers: AdminUser[];
  recentEvents: AdminAuditEvent[];
  system: {
    startedAt: number;
    nodeVersion: string;
  };
}
