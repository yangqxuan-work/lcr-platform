import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  INVITE_MAX_DAYS,
  INVITE_MAX_USES,
  INVITE_NOTE_MAX_LENGTH,
  MAX_EMAIL_DOMAINS,
  normalizeEmailDomains,
  type AdminAuditResponse,
  type AdminInviteResponse,
  type AdminInvitesResponse,
  type AdminOverview,
  type AdminUserResponse,
  type AdminUsersResponse,
  type AuditCategory,
  type CreateInviteRequest,
  type CreateInviteResponse,
  type RegistrationSettingsRequest,
  type RegistrationSettingsResponse,
  type ResetPasswordResponse,
  type SetUserRoleRequest,
  type SetUserStatusRequest,
} from "@lcr/shared";
import type { Database } from "../db.ts";
import { hashPassword, randomInviteCode } from "../auth/crypto.ts";
import { AuthFailure, sendError } from "../auth/routes.ts";
import {
  audit,
  createInvite,
  deleteUserSessions,
  findUserById,
  getRegistrationSettings,
  saveRegistrationSettings,
  setUserPassword,
  setUserRole,
  setUserStatus,
  type UserRow,
} from "../auth/store.ts";
import {
  countActiveInvites,
  countEventsSince,
  countUsersActiveSince,
  getAdminInvite,
  getAdminUser,
  listAdminInvites,
  listAdminUsers,
  listAuditEvents,
  revokeInvite,
  userCounts,
} from "./store.ts";

// /api/admin/*：只有 admin 角色能调用。每个改动都写一条 admin.* 审计，detail 里不放密码和邀请码明文。

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AdminDeps {
  db: Database;
  startedAt: number;
}

const idParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", maxLength: 64 } },
} as const;

const statusSchema = {
  params: idParams,
  body: {
    type: "object",
    required: ["status"],
    additionalProperties: false,
    properties: { status: { type: "string", enum: ["active", "disabled"] } },
  },
} as const;

const roleSchema = {
  params: idParams,
  body: {
    type: "object",
    required: ["role"],
    additionalProperties: false,
    properties: { role: { type: "string", enum: ["admin", "user"] } },
  },
} as const;

const registrationSchema = {
  body: {
    type: "object",
    required: ["registrationMode", "allowedEmailDomains", "requireApproval"],
    additionalProperties: false,
    properties: {
      registrationMode: { type: "string", enum: ["open", "invite", "closed"] },
      allowedEmailDomains: { type: "array", maxItems: MAX_EMAIL_DOMAINS, items: { type: "string", maxLength: 254 } },
      requireApproval: { type: "boolean" },
    },
  },
} as const;

const inviteSchema = {
  body: {
    type: "object",
    required: ["maxUses", "expiresInDays"],
    additionalProperties: false,
    properties: {
      note: { type: "string", maxLength: INVITE_NOTE_MAX_LENGTH },
      maxUses: { type: "integer", minimum: 1, maximum: INVITE_MAX_USES },
      expiresInDays: { type: "integer", minimum: 1, maximum: INVITE_MAX_DAYS },
    },
  },
} as const;

const auditSchema = {
  querystring: {
    type: "object",
    additionalProperties: false,
    properties: {
      before: { type: "integer", minimum: 1 },
      category: { type: "string", enum: ["auth", "user", "admin", "cli", "feedback", "mcp"] },
      userId: { type: "string", maxLength: 64 },
      limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    },
  },
} as const;

/** 临时密码和邀请码用同一套不易混淆的字符，方便管理员转告。 */
function temporaryPassword(): string {
  return randomInviteCode();
}

/** 被操作的账号。管理员不能在后台改自己，避免误把自己停用或降级后再也进不来。 */
function targetUser(db: Database, request: FastifyRequest<{ Params: { id: string } }>): UserRow {
  const user = findUserById(db, request.params.id);
  if (!user) throw new AuthFailure(404, "user_not_found");
  if (user.id === request.user!.id) throw new AuthFailure(400, "cannot_change_self");
  return user;
}

export async function registerAdmin(app: FastifyInstance, { db, startedAt }: AdminDeps): Promise<void> {
  await app.register(async (scope) => {
    // 登录检查在全局钩子里已经做过，这里只看角色。
    scope.addHook("onRequest", async (request, reply) => {
      if (request.user?.role !== "admin") return sendError(reply, 403, "forbidden");
    });

    const actor = (request: FastifyRequest) => ({ actorId: request.user!.id, ip: request.ip });
    const userResponse = (id: string): AdminUserResponse => ({ user: getAdminUser(db, id)! });

    scope.get("/overview", async (): Promise<AdminOverview> => {
      const now = Date.now();
      const settings = getRegistrationSettings(db);
      return {
        users: userCounts(db),
        activeUsers7d: countUsersActiveSince(db, now - 7 * DAY_MS),
        failedLogins24h: countEventsSince(db, "auth.login_failed", now - DAY_MS),
        activeInvites: countActiveInvites(db),
        registration: { ...settings },
        pendingUsers: listAdminUsers(db).filter((user) => user.status === "pending").slice(0, 10),
        recentEvents: listAuditEvents(db, { limit: 8 }).events,
        system: { startedAt, nodeVersion: process.version },
      };
    });

    // ---- 用户 ----

    scope.get("/users", async (): Promise<AdminUsersResponse> => ({ users: listAdminUsers(db) }));

    scope.post<{ Params: { id: string }; Body: SetUserStatusRequest }>("/users/:id/status", { schema: statusSchema }, async (request) => {
      const user = targetUser(db, request);
      const { status } = request.body;
      if (user.status !== status) {
        setUserStatus(db, user.id, status);
        const type = status === "disabled" ? "admin.disable" : user.status === "pending" ? "admin.approve" : "admin.enable";
        audit(db, { type, ...actor(request), userId: user.id, detail: { from: user.status } });
      }
      return userResponse(user.id);
    });

    scope.post<{ Params: { id: string }; Body: SetUserRoleRequest }>("/users/:id/role", { schema: roleSchema }, async (request) => {
      const user = targetUser(db, request);
      const { role } = request.body;
      if (user.role !== role) {
        setUserRole(db, user.id, role);
        audit(db, { type: "admin.set_role", ...actor(request), userId: user.id, detail: { role } });
      }
      return userResponse(user.id);
    });

    scope.post<{ Params: { id: string } }>("/users/:id/logout", { schema: { params: idParams } }, async (request) => {
      const user = targetUser(db, request);
      deleteUserSessions(db, user.id);
      audit(db, { type: "admin.force_logout", ...actor(request), userId: user.id });
      return userResponse(user.id);
    });

    scope.post<{ Params: { id: string } }>("/users/:id/password", { schema: { params: idParams } }, async (request): Promise<ResetPasswordResponse> => {
      const user = targetUser(db, request);
      const password = temporaryPassword();
      setUserPassword(db, user.id, await hashPassword(password));
      audit(db, { type: "admin.reset_password", ...actor(request), userId: user.id });
      return { ...userResponse(user.id), temporaryPassword: password };
    });

    // ---- 注册设置和邀请码 ----

    scope.get("/registration", async (): Promise<RegistrationSettingsResponse> => ({ settings: { ...getRegistrationSettings(db) } }));

    scope.put<{ Body: RegistrationSettingsRequest }>("/registration", { schema: registrationSchema }, async (request, reply) => {
      const domains = normalizeEmailDomains(request.body.allowedEmailDomains);
      if (!domains) return sendError(reply, 400, "invalid_domain");
      const settings = { ...request.body, allowedEmailDomains: domains };
      saveRegistrationSettings(db, settings);
      audit(db, { type: "admin.registration_settings", ...actor(request), detail: { ...settings } });
      const body: RegistrationSettingsResponse = { settings: getRegistrationSettings(db) };
      return body;
    });

    scope.get("/invites", async (): Promise<AdminInvitesResponse> => ({ invites: listAdminInvites(db) }));

    scope.post<{ Body: CreateInviteRequest }>("/invites", { schema: inviteSchema }, async (request, reply) => {
      const note = request.body.note?.trim() ?? "";
      if (/[\p{Cc}\p{Cf}]/u.test(note)) return sendError(reply, 400, "bad_request");
      const { maxUses, expiresInDays } = request.body;
      const created = createInvite(db, {
        createdBy: request.user!.id,
        note: note || undefined,
        maxUses,
        expiresInMs: expiresInDays * DAY_MS,
      });
      audit(db, { type: "admin.create_invite", ...actor(request), detail: { inviteId: created.id, maxUses, days: expiresInDays } });
      const body: CreateInviteResponse = { invite: getAdminInvite(db, created.id)!, code: created.code };
      return reply.code(201).send(body);
    });

    scope.post<{ Params: { id: string } }>("/invites/:id/revoke", { schema: { params: idParams } }, async (request): Promise<AdminInviteResponse> => {
      if (!getAdminInvite(db, request.params.id)) throw new AuthFailure(404, "invite_not_found");
      if (revokeInvite(db, request.params.id)) {
        audit(db, { type: "admin.revoke_invite", ...actor(request), detail: { inviteId: request.params.id } });
      }
      return { invite: getAdminInvite(db, request.params.id)! };
    });

    // ---- 审计 ----

    scope.get<{ Querystring: { before?: number; category?: AuditCategory; userId?: string; limit: number } }>(
      "/audit",
      { schema: auditSchema },
      async (request): Promise<AdminAuditResponse> => listAuditEvents(db, request.query),
    );
  }, { prefix: "/api/admin" });
}
