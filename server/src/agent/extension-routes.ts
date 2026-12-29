import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  MAX_SKILL_BODY_BYTES,
  MAX_USER_SKILLS,
  type AdminPluginEntry,
  type AdminPluginsResponse,
  type ExtensionErrorCode,
  type SetPluginAvailableRequest,
  type SetSkillEnabledRequest,
  type UpdateSkillRequest,
  type UpsertSkillRequest,
  type UserSkillDetail,
} from "@lcr/shared";
import type { ServerConfig } from "../config.ts";
import type { Database } from "../db.ts";
import { AuthFailure, sendError } from "../auth/routes.ts";
import { audit } from "../auth/store.ts";
import type { AgentRegistry } from "./registry.ts";
import { createSkillsStore, SkillsError } from "./skills-store.ts";
import type { PluginManifestEntry } from "./plugins.ts";
import {
  isGloballyAvailable,
  isPluginActive,
  manifestEntryById,
  readPluginManifest,
  setSystemPluginAvailable,
} from "./plugins.ts";

// 用户技能接口（ADR D5）：技能是用户自己填的提示词，只注入到自己的会话里。
// 所有接口都要登录；响应里只有技能内容，没有服务器路径。

export interface ExtensionRouteDeps {
  db: Database;
  config: ServerConfig;
  registry: AgentRegistry;
}

const nameParams = {
  type: "object",
  required: ["name"],
  properties: { name: { type: "string", minLength: 1, maxLength: 64 } },
} as const;

const UPSERT_BODY = {
  type: "object",
  required: ["name", "description", "content"],
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: 64 },
    description: { type: "string", minLength: 1, maxLength: 400 },
    content: { type: "string", minLength: 1, maxLength: MAX_SKILL_BODY_BYTES },
    enabled: { type: "boolean" },
  },
} as const;

const UPDATE_BODY = {
  type: "object",
  required: ["description", "content"],
  additionalProperties: false,
  properties: {
    description: { type: "string", minLength: 1, maxLength: 400 },
    content: { type: "string", minLength: 1, maxLength: MAX_SKILL_BODY_BYTES },
  },
} as const;

const ENABLE_BODY = {
  type: "object",
  required: ["enabled"],
  additionalProperties: false,
  properties: { enabled: { type: "boolean" } },
} as const;


function fail(error: SkillsError): AuthFailure {
  const status = error.code === "skill_not_found" ? 404 : error.code === "skill_exists" ? 409 : 400;
  return new AuthFailure(status, error.code, undefined, { message: error.message });
}

export async function registerExtensionRoutes(app: FastifyInstance, deps: ExtensionRouteDeps): Promise<void> {
  const { db, registry } = deps;
  // 每次请求新建一个 store（只存目录路径，没有可变的进程内状态）。
  const storeOf = async (request: FastifyRequest) => createSkillsStore((await registry.user(request.user!.id)).dirs.skillsDir);
  const actor = (request: FastifyRequest) => ({ actorId: request.user!.id, userId: request.user!.id, ip: request.ip });

  app.get("/api/me/skills", async (request) => {
    const store = await storeOf(request);
    return { skills: store.list(), maxSkills: MAX_USER_SKILLS, maxBodyBytes: MAX_SKILL_BODY_BYTES };
  });

  app.post<{ Body: UpsertSkillRequest }>("/api/me/skills", { schema: { body: UPSERT_BODY } }, async (request) => {
    const store = await storeOf(request);
    const detail = (() => {
      try {
        return store.create(request.body);
      } catch (error) {
        if (error instanceof SkillsError) throw fail(error);
        throw error;
      }
    })();
    audit(db, { type: "user.skill_create", ...actor(request), detail: { count: store.count() } });
    return detail;
  });

  app.put<{ Params: { name: string }; Body: UpdateSkillRequest }>("/api/me/skills/:name", {
    schema: { params: nameParams, body: UPDATE_BODY },
  }, async (request) => {
    const store = await storeOf(request);
    const detail = (() => {
      try {
        return store.update(request.params.name, request.body);
      } catch (error) {
        if (error instanceof SkillsError) throw fail(error);
        throw error;
      }
    })();
    audit(db, { type: "user.skill_update", ...actor(request), detail: { count: store.count() } });
    return detail;
  });

  app.patch<{ Params: { name: string }; Body: SetSkillEnabledRequest }>("/api/me/skills/:name", {
    schema: { params: nameParams, body: ENABLE_BODY },
  }, async (request) => {
    const store = await storeOf(request);
    const detail: UserSkillDetail = (() => {
      try {
        return store.setEnabled(request.params.name, request.body.enabled);
      } catch (error) {
        if (error instanceof SkillsError) throw fail(error);
        throw error;
      }
    })();
    audit(db, { type: "user.skill_set_enabled", ...actor(request), detail: { count: store.count() } });
    return { success: true, ...detail };
  });

  app.delete<{ Params: { name: string } }>("/api/me/skills/:name", { schema: { params: nameParams } }, async (request) => {
    const store = await storeOf(request);
    try {
      store.remove(request.params.name);
    } catch (error) {
      if (error instanceof SkillsError) throw fail(error);
      throw error;
    }
    audit(db, { type: "user.skill_delete", ...actor(request), detail: { count: store.count() } });
    return { success: true };
  });

  // ---- 插件 ----
  // 安装与资源声明由项目专用 Pi 包管理器管理。插件对用户不可见、不可控：
  // 是否加载只由管理员的全局可用和默认开启决定，所以这里只有管理接口。

  const { config } = deps;

  const pluginIdParams = {
    type: "object",
    required: ["id"],
    properties: { id: { type: "string", minLength: 1, maxLength: 64 } },
  } as const;

  const adminEntry = (entry: PluginManifestEntry): AdminPluginEntry => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    defaultEnabled: entry.defaultEnabled,
    version: entry.version,
    source: entry.source,
    available: isGloballyAvailable(config.systemDir, entry),
    active: isPluginActive(config.systemDir, entry),
    installed: entry.installed,
    ...(entry.reason ? { reason: entry.reason } : {}),
  });

  // 管理接口：只有 admin 角色能调用（和 /api/admin 的守卫一致），改动都写审计。
  await app.register(async (scope) => {
    scope.addHook("onRequest", async (request, reply) => {
      if (request.user?.role !== "admin") return sendError(reply, 403, "forbidden");
    });

    scope.get("/api/admin/plugins", async (): Promise<AdminPluginsResponse> => ({
      plugins: readPluginManifest(config.systemDir).map(adminEntry),
      installHint: "使用项目专用 Pi 包管理器安装：npm run plugins -- install npm:<包名>；无需额外登记。",
    }));

    scope.post<{ Params: { id: string }; Body: SetPluginAvailableRequest }>(
      "/api/admin/plugins/:id/available",
      { schema: { params: pluginIdParams, body: {
        type: "object", required: ["available"], additionalProperties: false,
        properties: { available: { type: "boolean" } },
      } } },
      async (request) => {
        const entry = manifestEntryById(config.systemDir, request.params.id);
        if (!entry) {
          throw new AuthFailure(404, "not_found", undefined, { message: `插件「${request.params.id}」不存在` });
        }
        if (request.body.available && (!entry.installed || entry.reason)) {
          throw new AuthFailure(409, "bad_request", undefined, { message: entry.reason || "插件尚未安装" });
        }
        setSystemPluginAvailable(config.systemDir, entry.id, request.body.available);
        audit(db, {
          type: request.body.available ? "admin.plugin_available" : "admin.plugin_unavailable",
          ...actor(request),
          detail: { id: entry.id },
        });
        return { success: true, ...adminEntry(entry) };
      },
    );
  });
}