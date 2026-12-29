import fs from "node:fs";
import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { CatalogModel, CatalogProvider, KeyGroup, ModelCatalog } from "@lcr/shared";

export type { CatalogModel, CatalogProvider, KeyGroup, ModelCatalog } from "@lcr/shared";

// 服务级的模型目录（ADR D14）：data/system/providers.json，管理员在后台改。
// 用户只能从这里选模型、填自己的 Key；自己的模型服务在 custom-providers.ts 里合并进来。

export const EMPTY_CATALOG: ModelCatalog = {
  keyGroups: [],
  providers: [],
  defaults: { provider: "", model: "", thinkingLevel: "off" },
};

function fail(message: string): never {
  throw new Error(`providers.json 格式不对：${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim()) fail(`${where} 必须是非空字符串`);
  return value;
}

function positive(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) fail(`${where} 必须是正整数`);
  return value;
}

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function parseThinkingLevelMap(raw: unknown, where: string): Record<string, string | null> {
  if (!isRecord(raw)) fail(`${where} 必须是对象`);
  for (const [level, value] of Object.entries(raw)) {
    if (!THINKING_LEVELS.has(level)) fail(`${where} 里的 ${level} 不是思考档位`);
    if (value !== null && (typeof value !== "string" || !value.trim())) fail(`${where}.${level} 必须是字符串或 null`);
  }
  return raw as Record<string, string | null>;
}

function parseRate(value: unknown, where: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1000) fail(`${where} 必须是 0 到 1000 之间的数字`);
  return value;
}

function parseModel(raw: unknown, where: string): CatalogModel {
  if (!isRecord(raw)) fail(`${where} 必须是对象`);
  const input = Array.isArray(raw.input) ? raw.input : ["text"];
  if (!input.every((item) => item === "text" || item === "image")) fail(`${where}.input 只能包含 text、image`);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") fail(`${where}.enabled 必须是 true 或 false`);
  const rate = parseRate(raw.rate, `${where}.rate`);
  return {
    id: str(raw.id, `${where}.id`),
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name : str(raw.id, `${where}.id`),
    input: input as ("text" | "image")[],
    reasoning: raw.reasoning === true,
    contextWindow: positive(raw.contextWindow, `${where}.contextWindow`),
    maxTokens: positive(raw.maxTokens, `${where}.maxTokens`),
    ...(typeof raw.description === "string" && raw.description.trim() ? { description: raw.description.trim().slice(0, 100) } : {}),
    ...(rate !== undefined ? { rate } : {}),
    ...(raw.enabled === false ? { enabled: false } : {}),
    ...(isRecord(raw.compat) ? { compat: raw.compat } : {}),
    ...(raw.thinkingLevelMap !== undefined
      ? { thinkingLevelMap: parseThinkingLevelMap(raw.thinkingLevelMap, `${where}.thinkingLevelMap`) }
      : {}),
  };
}

export function parseCatalog(raw: unknown): ModelCatalog {
  if (!isRecord(raw)) fail("顶层必须是对象");
  const keyGroups = (Array.isArray(raw.keyGroups) ? raw.keyGroups : []).map((group, index): KeyGroup => {
    if (!isRecord(group)) fail(`keyGroups[${index}] 必须是对象`);
    return {
      id: str(group.id, `keyGroups[${index}].id`),
      name: str(group.name, `keyGroups[${index}].name`),
      ...(typeof group.hint === "string" ? { hint: group.hint } : {}),
    };
  });
  const groupIds = new Set(keyGroups.map((group) => group.id));
  const seen = new Set<string>();
  const providers = (Array.isArray(raw.providers) ? raw.providers : []).map((provider, index): CatalogProvider => {
    const where = `providers[${index}]`;
    if (!isRecord(provider)) fail(`${where} 必须是对象`);
    const id = str(provider.id, `${where}.id`);
    if (seen.has(id)) fail(`${where}.id 重复：${id}`);
    seen.add(id);
    const keyGroup = str(provider.keyGroup, `${where}.keyGroup`);
    if (!groupIds.has(keyGroup)) fail(`${where}.keyGroup 不在 keyGroups 里：${keyGroup}`);
    const baseUrl = str(provider.baseUrl, `${where}.baseUrl`);
    if (!/^https?:\/\//.test(baseUrl)) fail(`${where}.baseUrl 必须是 http(s) 地址`);
    const models = Array.isArray(provider.models) ? provider.models : [];
    if (models.length === 0) fail(`${where}.models 不能为空`);
    const parsedModels = models.map((model, modelIndex) => parseModel(model, `${where}.models[${modelIndex}]`));
    const modelIds = new Set<string>();
    for (const model of parsedModels) {
      if (modelIds.has(model.id)) fail(`${where} 里模型 ID 重复：${model.id}`);
      modelIds.add(model.id);
    }
    return {
      id,
      name: typeof provider.name === "string" && provider.name.trim() ? provider.name : id,
      api: str(provider.api, `${where}.api`),
      baseUrl,
      keyGroup,
      models: parsedModels,
    };
  });
  const defaults = isRecord(raw.defaults) ? raw.defaults : {};
  const catalog: ModelCatalog = {
    keyGroups,
    providers,
    defaults: {
      provider: typeof defaults.provider === "string" ? defaults.provider : "",
      model: typeof defaults.model === "string" ? defaults.model : "",
      thinkingLevel: typeof defaults.thinkingLevel === "string" ? defaults.thinkingLevel : "off",
    },
  };
  if (catalog.defaults.provider) {
    const model = findCatalogModel(catalog, catalog.defaults.provider, catalog.defaults.model);
    if (!model) fail("defaults 指向的模型不在目录里");
    if (model.enabled === false) fail("默认模型已下架，请先换一个默认模型");
  }
  return catalog;
}

/** 销售端用的目录：去掉下架的模型，模型全下架的服务整个不出现。后台仍看完整目录。 */
export function liveCatalog(catalog: ModelCatalog): ModelCatalog {
  const providers = catalog.providers
    .map((provider) => ({ ...provider, models: provider.models.filter((model) => model.enabled !== false) }))
    .filter((provider) => provider.models.length > 0);
  return { ...catalog, providers };
}

/** 下架的模型，按「服务/模型」记；用来把"用不了"说清楚是"已下架"。 */
export function delistedModels(catalog: ModelCatalog): Set<string> {
  const result = new Set<string>();
  for (const provider of catalog.providers) {
    for (const model of provider.models) if (model.enabled === false) result.add(`${provider.id}/${model.id}`);
  }
  return result;
}

/** 文件不存在时返回空目录：服务照常启动，用户看到"管理员还没配置模型"。 */
export function loadCatalog(file: string): ModelCatalog {
  if (!fs.existsSync(file)) return EMPTY_CATALOG;
  return parseCatalog(JSON.parse(fs.readFileSync(file, "utf8")));
}

/** 原子写回目录；写之前把旧文件备份成 <file>.bak，校验要由调用方先做。 */
export function saveCatalog(file: string, catalog: ModelCatalog): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(catalog, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function findCatalogModel(catalog: ModelCatalog, providerId: string, modelId: string): CatalogModel | undefined {
  return catalog.providers.find((provider) => provider.id === providerId)?.models.find((model) => model.id === modelId);
}

export function providersInGroup(catalog: ModelCatalog, groupId: string): CatalogProvider[] {
  return catalog.providers.filter((provider) => provider.keyGroup === groupId);
}

/** 把目录注册到某个用户的 ModelRuntime。不带 apiKey 和请求头，Key 只来自用户自己的凭据。 */
export function registerCatalog(runtime: ModelRuntime, catalog: ModelCatalog): void {
  for (const provider of catalog.providers) {
    runtime.registerProvider(provider.id, {
      name: provider.name,
      baseUrl: provider.baseUrl,
      api: provider.api as never,
      models: provider.models.map((model) => ({
        id: model.id,
        name: model.name,
        input: model.input,
        reasoning: model.reasoning,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...(model.compat ? { compat: model.compat as never } : {}),
        ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap as never } : {}),
      })),
    });
  }
}
