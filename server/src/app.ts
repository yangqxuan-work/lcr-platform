import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import type { ServerConfig } from "./config.ts";
import type { Database } from "./db.ts";
import { registerAdmin } from "./admin/routes.ts";
import { registerFeedbackRoutes } from "./feedback/routes.ts";
import type { AgentRegistry } from "./agent/registry.ts";
import { AuthFailure, isApiRequest, registerAuth, sendError } from "./auth/routes.ts";
import { LoginThrottle } from "./auth/throttle.ts";
import { isHostAllowed, isSameOriginWrite } from "./http/request-security.ts";
import type { ErfClient } from "./legal/client.ts";
import { registerLegalRoutes } from "./legal/routes.ts";
import type { PkulawClient } from "./pkulaw/client.ts";
import { registerWechatRoutes, type WechatRouteDeps } from "./wechat/routes.ts";
import type { SessionHost } from "./wechat/types.ts";

export interface AppDeps {
  db: Database;
  config: ServerConfig;
  throttle?: LoginThrottle;
  logger?: boolean;
  /** 服务启动时间，管理后台概览里显示。 */
  startedAt?: number;
  /** 不传时不注册对话接口（只测登录和后台时用）。 */
  agent?: AgentRegistry;
  /** 法律检索服务客户端；不传时不注册 /api/legal。 */
  erf?: ErfClient;
  /** 北大法宝客户端；不传表示没有启用法条检索。 */
  pkulaw?: PkulawClient;
  /** 微信通道和会话入口，只给测试注入；不传时按环境变量选通道，会话入口用 agent。 */
  wechat?: Partial<Omit<WechatRouteDeps, "db" | "config">>;
}

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; "),
};

export async function buildApp({ db, config, throttle = new LoginThrottle(), logger = false, startedAt = Date.now(), agent, erf, pkulaw, wechat }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger, trustProxy: false });

  // 先挡住不可信的 Host 和跨站写请求，再做其他事。
  app.addHook("onRequest", async (request, reply) => {
    reply.headers(SECURITY_HEADERS);
    if (isApiRequest(request)) reply.header("cache-control", "no-store");
    if (!isHostAllowed(request.headers.host, config.allowedHostnames)) {
      return sendError(reply, 403, "untrusted_origin");
    }
    const safeMethod = request.method === "GET" || request.method === "HEAD";
    if (!safeMethod && !isSameOriginWrite(request.headers.origin, request.headers.host, request.protocol === "https")) {
      return sendError(reply, 403, "untrusted_origin");
    }
  });

  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, {
    global: false,
    errorResponseBuilder: (_request, context) =>
      new AuthFailure(429, "too_many_attempts", Math.max(1, Math.ceil(context.ttl / 1000))),
  });

  // 错误处理要在注册子作用域之前设好，子作用域注册时会继承它。
  app.setErrorHandler((error: FastifyError | AuthFailure, request, reply) => {
    if (error instanceof AuthFailure) return sendError(reply, error.statusCode, error.code, error.retryAfter, error.extra);
    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 400 && statusCode < 500) return sendError(reply, statusCode, "bad_request");
    request.log.error(error);
    return sendError(reply, 500, "internal_error");
  });

  registerAuth(app, { db, config, throttle });
  await registerAdmin(app, { db, startedAt });
  await registerFeedbackRoutes(app, { db, config });
  const { registerChatAuditRoutes } = await import("./audit/routes.ts");
  await registerChatAuditRoutes(app, { db, auditDir: path.join(config.systemDir, "audit") });
  if (erf) registerLegalRoutes(app, { erf, db });
  // 对话接口会加载 Pi，没传 agent 时不导入，只测登录和后台的测试就不会碰 Pi。
  if (agent) {
    const { registerAgentRoutes } = await import("./agent/routes.ts");
    await registerAgentRoutes(app, { db, registry: agent });
    const { registerModelRoutes } = await import("./agent/model-routes.ts");
    await registerModelRoutes(app, { db, config, registry: agent });
    const { registerExtensionRoutes } = await import("./agent/extension-routes.ts");
    await registerExtensionRoutes(app, { db, config, registry: agent });
  }
  if (agent || wechat) await registerWechatRoutes(app, { db, config, ...wechat, host: wechat?.host ?? (agent as unknown as SessionHost | undefined) });
  app.get("/api/health", async () => ({ ok: true }));

  // 带哈希的构建产物长期缓存；入口页每次都重新验证，保证发版后立即生效。
  const cacheHeaders = (distDir: string) => (reply: FastifyReply, filePath: string) => {
    const immutable = filePath.startsWith(path.join(distDir, "assets") + path.sep);
    reply.header("cache-control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
  };

  const hasWebDist = fs.existsSync(path.join(config.webDistDir, "index.html"));
  const hasAdminDist = fs.existsSync(path.join(config.adminDistDir, "index.html"));
  if (hasWebDist) {
    await app.register(fastifyStatic, { root: config.webDistDir, cacheControl: false, setHeaders: cacheHeaders(config.webDistDir) });
  }
  if (hasAdminDist) {
    await app.register(fastifyStatic, {
      root: config.adminDistDir,
      prefix: "/admin/",
      cacheControl: false,
      setHeaders: cacheHeaders(config.adminDistDir),
      // reply.sendFile 只需要注册一次。
      decorateReply: !hasWebDist,
    });
    app.get("/admin", (_request, reply) => reply.redirect("/admin/"));
  }

  // 两个前端都是单页应用：没有扩展名的页面路径返回各自的 index.html，由前端决定显示什么。
  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split("?")[0];
    const isPage = (request.method === "GET" || request.method === "HEAD") && !path.posix.basename(pathname).includes(".");
    if (isPage && !isApiRequest(request)) {
      if (pathname.startsWith("/admin/")) {
        if (hasAdminDist) return reply.sendFile("index.html", config.adminDistDir);
      }
      if (hasWebDist) {
        return reply.sendFile("index.html");
      }
    }
    return sendError(reply, 404, "not_found");
  });

  return app;
}
