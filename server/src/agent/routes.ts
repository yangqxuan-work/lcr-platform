import fs from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Database } from "../db.ts";
import { AuthFailure } from "../auth/routes.ts";
import { audit } from "../auth/store.ts";
import { registerFileRoutes } from "./files.ts";
import type { AgentCommand } from "./live-session.ts";
import { isValidSessionId, type AgentRegistry } from "./registry.ts";
import { listReports, readReport } from "./reports.ts";
import { buildUiContext, readSessionDetail } from "./session-reader.ts";
import { streamAgentEvents } from "./sse.ts";
import { clearLegalContext, parseLegalContext } from "../legal/context.ts";
import type { LegalChatContext } from "@lcr/shared";

// 对话接口（ADR D5–D7、D14）。路径和返回形状尽量和 pi-web 0.12.2 一致，方便搬界面；
// 所有接口都要登录，会话只在当前用户自己的目录里找，别人的会话一律当作不存在。

export interface AgentRouteDeps {
  db: Database;
  registry: AgentRegistry;
}

const idParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", minLength: 1, maxLength: 80 } },
} as const;

const groupParams = {
  type: "object",
  required: ["groupId"],
  properties: { groupId: { type: "string", minLength: 1, maxLength: 64 } },
} as const;

/** 消息里可能带图片，放宽到 20MB。 */
const AGENT_BODY_LIMIT = 20 * 1024 * 1024;
const MAX_DELETE_IDS = 100;

function tailOf(value: unknown): number {
  const tail = Number(value);
  return Number.isFinite(tail) && tail > 0 ? Math.min(Math.floor(tail), 1000) : 50;
}

function commandOf(body: unknown): AgentCommand {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new AuthFailure(400, "bad_request");
  const command = body as Record<string, unknown>;
  if (typeof command.type !== "string") throw new AuthFailure(400, "bad_request");
  return command as AgentCommand;
}

/** 把 legal_context 从命令里取出来（Pi 不认识这个字段）；没带返回 null。 */
function takeLegalContext(command: AgentCommand): LegalChatContext | null {
  const holder = command as Record<string, unknown>;
  if (!("legal_context" in holder)) return null;
  const raw = holder.legal_context;
  delete holder.legal_context;
  return raw === undefined || raw === null ? null : parseLegalContext(raw);
}

function notFound(isPrompt: boolean): AuthFailure {
  return new AuthFailure(404, "session_not_found", undefined, isPrompt ? { accepted: false } : undefined);
}

function isPromptCommand(command: AgentCommand): boolean {
  return command.type === "prompt" || command.type === "steer" || command.type === "follow_up";
}

export async function registerAgentRoutes(app: FastifyInstance, deps: AgentRouteDeps): Promise<void> {
  const { db, registry } = deps;
  const userIdOf = (request: FastifyRequest) => request.user!.id;

  await registerFileRoutes(app, { db, registry });

  /** 打开会话文件只读，不启动会话。 */
  const readManager = async (userId: string, sessionId: string) => {
    const file = await registry.sessionFile(userId, sessionId);
    if (!file) throw notFound(false);
    return { file, manager: SessionManager.open(file, (await registry.user(userId)).dirs.sessionsDir) };
  };

  app.get("/api/models", async (request) => (await registry.user(userIdOf(request))).models());

  /** 模型模式：auto（默认 DeepSeek-V4.1-Flash-1214）、deepseek 或 kimi。 */
  app.put<{ Body: { mode: string } }>("/api/me/model-mode", {
    schema: {
      body: { type: "object", required: ["mode"], additionalProperties: false, properties: { mode: { type: "string", enum: ["auto", "deepseek", "kimi"] } } },
    },
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
  }, async (request) => {
    const user = await registry.user(userIdOf(request));
    user.setModelMode(request.body.mode as never);
    audit(db, { type: "user.set_model_mode", actorId: user.userId, userId: user.userId, ip: request.ip, detail: { mode: user.getModelMode() } });
    return { mode: user.getModelMode() };
  });

  app.get("/api/me/keys", async (request) => ({ groups: (await registry.user(userIdOf(request))).keySummaries() }));

  app.put<{ Params: { groupId: string }; Body: { key: string } }>("/api/me/keys/:groupId", {
    schema: {
      params: groupParams,
      body: { type: "object", required: ["key"], additionalProperties: false, properties: { key: { type: "string", maxLength: 1024 } } },
    },
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  }, async (request) => {
    const user = await registry.user(userIdOf(request));
    const summary = await user.setKey(request.params.groupId, request.body.key);
    audit(db, { type: "user.set_api_key", actorId: user.userId, userId: user.userId, ip: request.ip, detail: { groupId: summary.id } });
    return summary;
  });

  app.delete<{ Params: { groupId: string } }>("/api/me/keys/:groupId", { schema: { params: groupParams } }, async (request) => {
    const user = await registry.user(userIdOf(request));
    await user.deleteKey(request.params.groupId);
    audit(db, { type: "user.delete_api_key", actorId: user.userId, userId: user.userId, ip: request.ip, detail: { groupId: request.params.groupId } });
    return { ok: true };
  });

  app.get("/api/me/reports", async (request) => ({ reports: listReports((await registry.user(userIdOf(request))).dirs.reportsDir) }));

  app.get<{ Querystring: { path?: string } }>("/api/me/reports/content", async (request) => {
    const { dirs } = await registry.user(userIdOf(request));
    return readReport(dirs.reportsDir, typeof request.query.path === "string" ? request.query.path : "");
  });

  app.get("/api/sessions", async (request) => {
    const userId = userIdOf(request);
    const { dirs } = await registry.user(userId);
    const sessions = await SessionManager.list(dirs.workspaceDir, dirs.sessionsDir);
    const runningSessionIds = registry.runningSessionIds(userId);
    return {
      sessions: sessions
        .sort((a, b) => b.modified.getTime() - a.modified.getTime())
        .map((session) => ({
          path: "",
          id: session.id,
          cwd: "/workspace",
          ...(session.name ? { name: session.name } : {}),
          created: session.created.toISOString(),
          modified: session.modified.toISOString(),
          messageCount: session.messageCount,
          firstMessage: session.firstMessage,
        })),
      sessionListVersion: 0,
      runningSessionIds,
      awaitingInputSessionIds: [],
      completionNotificationSuppressedSessionIds: [],
    };
  });

  app.get<{ Params: { id: string }; Querystring: { tail?: string; before?: string } }>("/api/sessions/:id", {
    schema: { params: idParams },
  }, async (request) => {
    const { file, manager } = await readManager(userIdOf(request), request.params.id);
    const before = typeof request.query.before === "string" && request.query.before ? request.query.before : undefined;
    return readSessionDetail(manager, file, { tail: tailOf(request.query.tail), ...(before ? { beforeId: before } : {}) });
  });

  app.get<{ Params: { id: string }; Querystring: { tail?: string; before?: string } }>("/api/sessions/:id/context", {
    schema: { params: idParams },
  }, async (request) => {
    const { manager } = await readManager(userIdOf(request), request.params.id);
    const tail = tailOf(request.query.tail);
    const before = typeof request.query.before === "string" && request.query.before ? request.query.before : undefined;
    const context = buildUiContext(manager.getEntries(), manager.getLeafId(), { tail, ...(before ? { beforeId: before } : {}) });
    return { context, tail, before: before ?? null };
  });

  app.patch<{ Params: { id: string }; Body: { name: string } }>("/api/sessions/:id", {
    schema: {
      params: idParams,
      body: { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string", maxLength: 200 } } },
    },
  }, async (request) => {
    const userId = userIdOf(request);
    const name = request.body.name.trim();
    if (!name) throw new AuthFailure(400, "bad_request");
    // 会话正在运行时改它内存里的记录，否则直接追加到文件。
    const live = registry.live(userId, request.params.id);
    if (live) await live.send({ type: "set_session_name", name });
    else (await readManager(userId, request.params.id)).manager.appendSessionInfo(name);
    return { success: true };
  });

  /** 删掉一个会话：先停掉正在跑的，再删会话文件。返回是否真的删了。 */
  const deleteSession = async (userId: string, id: string): Promise<boolean> => {
    const file = await registry.sessionFile(userId, id);
    if (!file) return false;
    await registry.close(userId, id);
    fs.rmSync(file, { force: true });
    clearLegalContext(db, id);
    return true;
  };

  app.delete<{ Params: { id: string } }>("/api/sessions/:id", { schema: { params: idParams } }, async (request) => {
    if (!(await deleteSession(userIdOf(request), request.params.id))) throw notFound(false);
    return { success: true };
  });

  // 页面打开一个会话时用：会话在跑就带上它的状态，没在跑只确认会话存在。
  app.get<{ Params: { id: string } }>("/api/sessions/:id/state", { schema: { params: idParams } }, async (request) => {
    const userId = userIdOf(request);
    const live = registry.live(userId, request.params.id);
    if (live) return { running: true, state: live.state() };
    if (!(await registry.sessionFile(userId, request.params.id))) throw notFound(false);
    return { running: false };
  });

  app.post<{ Body: { ids: string[] } }>("/api/sessions/delete", {
    schema: {
      body: {
        type: "object",
        required: ["ids"],
        additionalProperties: false,
        properties: { ids: { type: "array", minItems: 1, maxItems: MAX_DELETE_IDS, items: { type: "string", maxLength: 80 } } },
      },
    },
  }, async (request) => {
    const userId = userIdOf(request);
    const deleted: string[] = [];
    const missing: string[] = [];
    for (const id of new Set(request.body.ids)) {
      if (await deleteSession(userId, id)) deleted.push(id);
      else missing.push(id);
    }
    return { deleted, missing, running: [] };
  });

  app.get("/api/agent/running", async (request) => ({
    sessionListVersion: 0,
    runningSessionIds: registry.runningSessionIds(userIdOf(request)),
    awaitingInputSessionIds: [],
    completionNotificationSuppressedSessionIds: [],
    sessionUiStateRevision: 0,
  }));

  app.post<{ Body: Record<string, unknown> }>("/api/agent/new", { bodyLimit: AGENT_BODY_LIMIT }, async (request) => {
    const body = request.body;
    const { provider, modelId, thinkingLevel, cwd: _cwd, toolNames: _toolNames, ...rest } = commandOf({ type: "ensure_session", ...body });
    void _cwd;
    void _toolNames;
    if ((provider === undefined) !== (modelId === undefined)) throw new AuthFailure(400, "bad_request");
    if ([provider, modelId, thinkingLevel].some((value) => value !== undefined && typeof value !== "string")) {
      throw new AuthFailure(400, "bad_request");
    }
    const command = rest as AgentCommand;
    const legalContext = takeLegalContext(command);
    const session = await registry.create(userIdOf(request), {
      ...(provider ? { provider: provider as string, modelId: modelId as string } : {}),
      ...(thinkingLevel ? { thinkingLevel: thinkingLevel as string } : {}),
    });
    const model = session.inner.model ? { provider: session.inner.model.provider, modelId: session.inner.model.id } : null;
    const base = { success: true, sessionId: session.id, model, thinkingLevel: session.inner.thinkingLevel };
    if (legalContext) registry.bindLegalContext(userIdOf(request), session, legalContext, isPromptCommand(command));
    if (command.type === "ensure_session") return { ...base, data: null };
    return { ...base, data: await sendCommand(session, command) };
  });

  app.post<{ Params: { id: string }; Body: unknown }>("/api/agent/:id", {
    schema: { params: idParams },
    bodyLimit: AGENT_BODY_LIMIT,
  }, async (request) => {
    const command = commandOf(request.body);
    const userId = userIdOf(request);
    const legalContext = takeLegalContext(command);
    const session = isValidSessionId(request.params.id) ? await registry.open(userId, request.params.id) : null;
    if (!session) throw notFound(isPromptCommand(command));
    if (legalContext) registry.bindLegalContext(userId, session, legalContext, isPromptCommand(command));
    return { success: true, data: await sendCommand(session, command) };
  });

  app.get<{ Params: { id: string } }>("/api/agent/:id", { schema: { params: idParams } }, async (request) => {
    const session = registry.live(userIdOf(request), request.params.id);
    return session ? { running: true, state: session.state() } : { running: false };
  });

  app.get<{ Params: { id: string } }>("/api/agent/:id/events", { schema: { params: idParams } }, async (request, reply) => {
    const userId = userIdOf(request);
    const { id } = request.params;
    const live = registry.live(userId, id);
    if (!live && !(await registry.sessionFile(userId, id))) throw notFound(false);
    const sessionPromise = live
      ? Promise.resolve(live)
      : registry.open(userId, id).then((session) => {
          if (!session) throw new Error("会话不存在");
          return session;
        });
    streamAgentEvents(request, reply, id, sessionPromise);
    return reply;
  });

  /** 发消息类命令出了意外错误时也要带上 accepted:false，前端据此把消息放回输入框。 */
  async function sendCommand(session: NonNullable<Awaited<ReturnType<AgentRegistry["open"]>>>, command: AgentCommand) {
    try {
      return await session.send(command);
    } catch (error) {
      if (error instanceof AuthFailure || !isPromptCommand(command)) throw error;
      app.log.error(error);
      throw new AuthFailure(500, "prompt_rejected", undefined, { accepted: false });
    }
  }
}
