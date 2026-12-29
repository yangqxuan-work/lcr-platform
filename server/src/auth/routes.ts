import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  defaultDisplayName,
  emailDomainAllowed,
  validateDisplayName,
  validateEmail,
  validatePassword,
  type ApiError,
  type AuthConfig,
  type AuthErrorCode,
  type LoginRequest,
  type MeResponse,
  type OnboardingState,
  type RegisterRequest,
  type RegisterResponse,
  type UserStatus,
} from "@lcr/shared";
import type { ServerConfig } from "../config.ts";
import type { Database } from "../db.ts";
import { burnPasswordCheck, hashPassword, normalizeInviteCode, verifyPassword } from "./crypto.ts";
import {
  audit,
  consumeInvite,
  createSession,
  deleteSession,
  findUserByEmail,
  getRegistrationSettings,
  insertUser,
  normalizeEmail,
  resolveSession,
  toPublicUser,
  touchLogin,
  transaction,
  type UserRow,
} from "./store.ts";
import { LoginThrottle, retryAfterSeconds } from "./throttle.ts";

export const SESSION_COOKIE = "lcr_session";

/** 这些接口不需要登录。其余 /api 接口都要求有效会话。 */
export const PUBLIC_API_ROUTES = new Set([
  "/api/health",
  "/api/auth/config",
  "/api/auth/login",
  "/api/auth/register",
]);

declare module "fastify" {
  interface FastifyRequest {
    /** 当前登录用户；未登录或非 /api 请求为 null。 */
    user: UserRow | null;
  }
}

/** 抛出后由全局错误处理转成 { error } 响应。 */
export class AuthFailure extends Error {
  readonly statusCode: number;
  readonly code: AuthErrorCode;
  readonly retryAfter?: number;
  readonly extra?: Pick<ApiError, "message" | "accepted">;
  constructor(statusCode: number, code: AuthErrorCode, retryAfter?: number, extra?: Pick<ApiError, "message" | "accepted">) {
    super(code);
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfter = retryAfter;
    this.extra = extra;
  }
}

export function sendError(
  reply: FastifyReply,
  statusCode: number,
  error: AuthErrorCode,
  retryAfter?: number,
  extra?: Pick<ApiError, "message" | "accepted">,
) {
  const body: ApiError = { error, ...(retryAfter ? { retryAfter } : {}), ...extra };
  if (retryAfter) reply.header("retry-after", String(retryAfter));
  return reply.code(statusCode).send(body);
}

function cookieOptions(config: ServerConfig) {
  return { path: "/", httpOnly: true, sameSite: "lax", secure: config.cookieSecure } as const;
}

export function setSessionCookie(reply: FastifyReply, token: string, config: ServerConfig): void {
  reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions(config), maxAge: Math.floor(config.sessionTtlMs / 1000) });
}

function clearSessionCookie(reply: FastifyReply, config: ServerConfig): void {
  reply.clearCookie(SESSION_COOKIE, cookieOptions(config));
}

/** 同时看原始路径和匹配到的路由，避免编码过的路径绕过判断。 */
export function isApiRequest(request: FastifyRequest): boolean {
  return request.url.startsWith("/api/") || (request.routeOptions.url?.startsWith("/api/") ?? false);
}

function clientMeta(request: FastifyRequest) {
  return { ip: request.ip, userAgent: request.headers["user-agent"] };
}

const loginSchema = {
  body: {
    type: "object",
    required: ["email", "password"],
    additionalProperties: false,
    properties: {
      email: { type: "string", maxLength: 254 },
      password: { type: "string", maxLength: 256 },
    },
  },
} as const;

const registerSchema = {
  body: {
    type: "object",
    required: ["email", "password"],
    additionalProperties: false,
    properties: {
      email: { type: "string", maxLength: 254 },
      displayName: { type: "string", maxLength: 100 },
      password: { type: "string", maxLength: 256 },
      inviteCode: { type: "string", maxLength: 64 },
    },
  },
} as const;

export interface AuthDeps {
  db: Database;
  config: ServerConfig;
  throttle: LoginThrottle;
}

export function registerAuth(app: FastifyInstance, { db, config, throttle }: AuthDeps): void {
  app.decorateRequest("user", null);

  // 只在 /api 请求上识别会话，静态资源不碰数据库。
  app.addHook("onRequest", async (request, reply) => {
    if (!isApiRequest(request)) return;
    const token = request.cookies[SESSION_COOKIE];
    if (token) {
      const session = resolveSession(db, token, config.sessionTtlMs);
      if (session) {
        request.user = session.user;
        if (session.renewed) setSessionCookie(reply, token, config);
      } else {
        clearSessionCookie(reply, config);
      }
    }
    if (!request.user && !PUBLIC_API_ROUTES.has(request.routeOptions.url ?? "")) {
      return sendError(reply, 401, "unauthenticated");
    }
  });

  app.get("/api/auth/config", async (): Promise<AuthConfig> => {
    const settings = getRegistrationSettings(db);
    return {
      registrationMode: settings.registrationMode,
      allowedEmailDomains: settings.allowedEmailDomains,
      requireApproval: settings.requireApproval,
    };
  });

  app.post<{ Body: LoginRequest }>("/api/auth/login", {
    schema: loginSchema,
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const email = normalizeEmail(request.body.email);
    const emailKey = `email:${email}`;
    const keys = [emailKey, `ip:${request.ip}`];
    const wait = throttle.retryAfterMs(keys);
    if (wait > 0) return sendError(reply, 429, "too_many_attempts", retryAfterSeconds(wait));

    const user = findUserByEmail(db, email);
    let passwordOk = false;
    if (user) passwordOk = await verifyPassword(request.body.password, user.password_hash);
    else await burnPasswordCheck(request.body.password);
    if (!user || !passwordOk) {
      throttle.recordFailure(keys);
      audit(db, { type: "auth.login_failed", userId: user?.id, ip: request.ip });
      return sendError(reply, 401, "invalid_credentials");
    }

    // 密码正确后才告诉对方账号状态，避免借此探测哪些邮箱注册过。
    throttle.recordSuccess(emailKey);
    if (user.status === "pending") return sendError(reply, 403, "account_pending");
    if (user.status === "disabled") return sendError(reply, 403, "account_disabled");

    const previous = request.cookies[SESSION_COOKIE];
    if (previous) deleteSession(db, previous);
    setSessionCookie(reply, createSession(db, user.id, config.sessionTtlMs, clientMeta(request)), config);
    touchLogin(db, user.id);
    audit(db, { type: "auth.login", userId: user.id, ip: request.ip });
    const body: MeResponse = { user: toPublicUser(user) };
    return body;
  });

  app.post<{ Body: RegisterRequest }>("/api/auth/register", {
    schema: registerSchema,
    config: { rateLimit: { max: 10, timeWindow: "10 minutes" } },
  }, async (request, reply) => {
    const settings = getRegistrationSettings(db);
    if (settings.registrationMode === "closed") return sendError(reply, 403, "registration_closed");

    const email = normalizeEmail(request.body.email);
    const displayName = request.body.displayName?.trim() || defaultDisplayName(email);
    const { password } = request.body;
    const inviteCode = normalizeInviteCode(request.body.inviteCode ?? "");
    const invalid = validateEmail(email) ?? validateDisplayName(displayName) ?? validatePassword(password, email);
    if (invalid) return sendError(reply, 400, invalid);
    if (settings.registrationMode === "invite" && !inviteCode) return sendError(reply, 400, "invite_required");
    // 邀请码也不能绕过邮箱域名：先于消耗邀请码检查，域名不对时邀请码不会被用掉。
    if (!emailDomainAllowed(email, settings.allowedEmailDomains)) {
      return sendError(reply, 403, "email_domain_not_allowed");
    }

    const passwordHash = await hashPassword(password);
    // 邀请码先于邮箱查重校验：没有有效邀请码的人无法借注册接口探测邮箱。
    const user = transaction(db, () => {
      const inviteId = inviteCode ? consumeInvite(db, inviteCode) : null;
      if (inviteCode && !inviteId) throw new AuthFailure(400, "invite_invalid");
      if (findUserByEmail(db, email)) throw new AuthFailure(409, "email_taken");
      const status: UserStatus = inviteId || !settings.requireApproval ? "active" : "pending";
      const created = insertUser(db, { email, displayName, passwordHash, role: "user", status, inviteId });
      audit(db, { type: "user.register", userId: created.id, ip: request.ip, detail: { status, viaInvite: Boolean(inviteId) } });
      return created;
    });

    if (user.status === "active") {
      setSessionCookie(reply, createSession(db, user.id, config.sessionTtlMs, clientMeta(request)), config);
      touchLogin(db, user.id);
    }
    const body: RegisterResponse = { user: toPublicUser(user) };
    return reply.code(201).send(body);
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) deleteSession(db, token);
    clearSessionCookie(reply, config);
    audit(db, { type: "auth.logout", userId: request.user?.id, ip: request.ip });
    return reply.code(204).send();
  });

  app.get("/api/auth/me", async (request): Promise<MeResponse> => ({ user: toPublicUser(request.user!) }));

  // 快速开始引导：每个账号只自动弹一次，看完或跳过都记下来；设置里随时可以再打开。
  app.get("/api/me/onboarding", async (request): Promise<OnboardingState> => ({ seen: request.user!.onboarded_at != null }));
  app.post("/api/me/onboarding", async (request, reply) => {
    db.prepare("UPDATE users SET onboarded_at = COALESCE(onboarded_at, ?) WHERE id = ?").run(Date.now(), request.user!.id);
    return reply.code(204).send();
  });
}
