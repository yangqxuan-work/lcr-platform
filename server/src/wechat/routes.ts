import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { WechatStatus } from "@lcr/shared";
import type { ServerConfig } from "../config.ts";
import type { Database } from "../db.ts";
import { IlinkChannel } from "./ilink.ts";
import { WechatService, type WechatServiceOptions } from "./service.ts";
import { SecretStore } from "./store.ts";
import { NotAvailableChannel, type SessionHost, type WechatChannel } from "./types.ts";

// 设置页的「微信连接」接口：/api/wechat/*。登录由全局钩子保证，写请求的同源检查在 app.ts 的 onRequest 里。

export interface WechatRouteDeps {
  db: Database;
  config: ServerConfig;
  host?: SessionHost;
  /** 测试注入；不传时按环境变量选。 */
  channel?: WechatChannel;
  /** 测试里不想自动恢复连接时设为 false。 */
  resume?: boolean;
  /** 只给测试调快节奏。 */
  pollIntervalMs?: WechatServiceOptions["pollIntervalMs"];
  replyTimeoutMs?: WechatServiceOptions["replyTimeoutMs"];
  rate?: WechatServiceOptions["rate"];
  log?: WechatServiceOptions["log"];
}

/** LCR_WECHAT_CHANNEL=ilink 才启用真实通道；默认不启用，状态里如实说明。 */
export function channelFromEnv(env: NodeJS.ProcessEnv = process.env): WechatChannel {
  if (env.LCR_WECHAT_CHANNEL === "ilink") return new IlinkChannel();
  return new NotAvailableChannel("服务端还没有启用微信通道，请联系管理员。");
}

export async function registerWechatRoutes(app: FastifyInstance, deps: WechatRouteDeps): Promise<WechatService> {
  const service = new WechatService({
    db: deps.db,
    secrets: new SecretStore(path.join(deps.config.systemDir, "wechat")),
    channel: deps.channel ?? channelFromEnv(),
    host: deps.host,
    pollIntervalMs: deps.pollIntervalMs,
    replyTimeoutMs: deps.replyTimeoutMs,
    rate: deps.rate,
    log: (event) => {
      app.log.info({ event }, "wechat");
      deps.log?.(event);
    },
  });
  app.addHook("onClose", async () => service.shutdown());

  const userId = (request: { user?: { id: string } | null }): string => request.user!.id;

  app.get("/api/wechat/status", async (request): Promise<WechatStatus> => service.status(userId(request)));
  app.post("/api/wechat/connect", async (request): Promise<WechatStatus> => service.connect(userId(request)));
  app.post("/api/wechat/reconnect", async (request): Promise<WechatStatus> => service.reconnect(userId(request)));
  app.delete("/api/wechat/binding", async (request): Promise<WechatStatus> => service.unbind(userId(request)));

  if (deps.resume !== false) void service.resume().catch(() => app.log.warn({ event: "resume_failed" }, "wechat"));
  return service;
}
