import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { CUSTOM_API_TYPES, type AdminModelsResponse, type CustomApiType } from "@lcr/shared";
import type { Database } from "../db.ts";
import { AuthFailure, sendError } from "../auth/routes.ts";
import { audit } from "../auth/store.ts";
import { parseCatalog, saveCatalog, type ModelCatalog } from "./catalog.ts";
import { countCustomProviders, ProviderInputError } from "./custom-providers.ts";
import type { AgentRegistry } from "./registry.ts";
import { UnsafeUrlError } from "./url-guard.ts";

// 模型配置接口（ADR D14）：
// /api/models/custom/* 是登录用户自己的模型服务（Key 只存自己的目录）；
// /api/admin/models 是管理员维护的系统目录，写回 data/system/providers.json 并热加载。

export interface ModelRouteDeps {
  db: Database;
  config: { systemDir: string; usersDir: string };
  registry: AgentRegistry;
}

const customProviderBody = {
  type: "object",
  required: ["name", "api", "baseUrl", "models"],
  additionalProperties: false,
  properties: {
    name: { type: "string", maxLength: 64 },
    api: { type: "string", maxLength: 64 },
    baseUrl: { type: "string", maxLength: 512 },
    key: { type: "string", maxLength: 1024 },
    models: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: {
        type: "object",
        required: ["id", "contextWindow", "maxTokens"],
        additionalProperties: false,
        properties: {
          id: { type: "string", maxLength: 100 },
          name: { type: "string", maxLength: 100 },
          contextWindow: { type: "integer", minimum: 1, maximum: 100_000_000 },
          maxTokens: { type: "integer", minimum: 1, maximum: 100_000_000 },
          image: { type: "boolean" },
          reasoning: { type: "boolean" },
        },
      },
    },
  },
} as const;

const customProviderParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", minLength: 1, maxLength: 80 } },
} as const;

const discoverBody = {
  type: "object",
  required: ["api", "baseUrl"],
  additionalProperties: false,
  properties: {
    api: { type: "string", enum: [...CUSTOM_API_TYPES] },
    baseUrl: { type: "string", minLength: 1, maxLength: 512 },
    key: { type: "string", maxLength: 1024 },
    id: { type: "string", minLength: 1, maxLength: 80 },
  },
} as const;

/** 表单校验错误转成带中文说明的 400；其他错误原样抛（包括 probe 的 provider_test_failed）。 */
function translateInput(error: unknown): never {
  if (error instanceof ProviderInputError) throw new AuthFailure(400, error.code, undefined, { message: error.message });
  if (error instanceof UnsafeUrlError) throw new AuthFailure(400, "unsafe_provider_url", undefined, { message: error.message });
  throw error;
}

export async function registerModelRoutes(app: FastifyInstance, deps: ModelRouteDeps): Promise<void> {
  const { db, config, registry } = deps;

  // ---- 用户自己的模型服务 ----

  app.get("/api/models/custom", async (request) => ({
    services: await (await registry.user(request.user!.id)).customSummaries(),
  }));

  // 拉取模型列表：只返回 id/名称，Key 用完即弃（id 指已保存服务时可以不填 Key）。
  app.post<{ Body: { api: CustomApiType; baseUrl: string; key?: string; id?: string } }>("/api/models/custom/discover", {
    schema: { body: discoverBody },
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
  }, async (request) => {
    const { id, ...input } = request.body;
    return { models: await (await registry.user(request.user!.id)).discoverCustomModels(input, id) };
  });

  app.post<{ Body: unknown }>("/api/models/custom/test", {
    schema: { body: customProviderBody },
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
  }, async (request) => {
    try {
      await (await registry.user(request.user!.id)).testCustomProvider(request.body);
    } catch (error) {
      translateInput(error);
    }
    return { ok: true };
  });

  app.post<{ Params: { id: string }; Body: unknown }>("/api/models/custom/:id/test", {
    schema: { params: customProviderParams, body: customProviderBody },
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
  }, async (request) => {
    try {
      await (await registry.user(request.user!.id)).testCustomProvider(request.body, request.params.id);
    } catch (error) {
      translateInput(error);
    }
    return { ok: true };
  });

  app.post<{ Body: unknown }>("/api/models/custom", {
    schema: { body: customProviderBody },
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  }, async (request) => {
    const user = await registry.user(request.user!.id);
    let id = "";
    try {
      id = await user.saveCustomProvider(request.body);
    } catch (error) {
      translateInput(error);
    }
    audit(db, { type: "user.save_custom_provider", actorId: user.userId, userId: user.userId, ip: request.ip, detail: { count: (await user.customSummaries()).length } });
    return { ok: true, id };
  });

  app.put<{ Params: { id: string }; Body: unknown }>("/api/models/custom/:id", {
    schema: { params: customProviderParams, body: customProviderBody },
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  }, async (request) => {
    const user = await registry.user(request.user!.id);
    try {
      await user.saveCustomProvider(request.body, request.params.id);
    } catch (error) {
      translateInput(error);
    }
    audit(db, { type: "user.save_custom_provider", actorId: user.userId, userId: user.userId, ip: request.ip, detail: { count: (await user.customSummaries()).length } });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/models/custom/:id", { schema: { params: customProviderParams } }, async (request) => {
    const user = await registry.user(request.user!.id);
    try {
      await user.deleteCustomProvider(request.params.id);
    } catch (error) {
      translateInput(error);
    }
    audit(db, { type: "user.delete_custom_provider", actorId: user.userId, userId: user.userId, ip: request.ip, detail: { count: (await user.customSummaries()).length } });
    return { ok: true };
  });

  // ---- 管理员维护系统目录 ----

  await app.register(async (scope) => {
    scope.addHook("onRequest", async (request, reply) => {
      if (request.user?.role !== "admin") return sendError(reply, 403, "forbidden");
    });

    const modelsResponse = (): AdminModelsResponse => ({
      catalog: registry.catalog,
      custom: countCustomProviders(config.usersDir),
    });

    scope.get("/models", async (): Promise<AdminModelsResponse> => modelsResponse());

    scope.put<{ Body: unknown }>("/models", { bodyLimit: 2 * 1024 * 1024 }, async (request): Promise<AdminModelsResponse> => {
      let catalog: ModelCatalog;
      try {
        // 请求体是 { catalog }；缺了 providers 当作格式错误，不能悄悄存成空目录。
        const raw = (request.body as { catalog?: { providers?: unknown } } | null)?.catalog;
        if (!raw || typeof raw !== "object" || !Array.isArray(raw.providers)) throw new Error("请求里缺少 catalog.providers");
        catalog = parseCatalog(raw);
      } catch (error) {
        throw new AuthFailure(400, "bad_request", undefined, { message: error instanceof Error ? error.message : String(error) });
      }
      saveCatalog(path.join(config.systemDir, "providers.json"), catalog);
      // 新会话立刻用新目录；正在跑的会话继续用老的。
      registry.reloadCatalog(catalog);
      const models = catalog.providers.flatMap((provider) => provider.models);
      audit(db, {
        type: "admin.models_updated",
        actorId: request.user!.id,
        ip: request.ip,
        detail: { providers: catalog.providers.length, models: models.length, enabled: models.filter((model) => model.enabled !== false).length },
      });
      return modelsResponse();
    });
  }, { prefix: "/api/admin" });
}