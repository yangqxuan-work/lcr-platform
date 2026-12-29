import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  CUSTOM_API_TYPES,
  CUSTOM_BASE_URL_MAX,
  CUSTOM_CONTEXT_WINDOW_MAX,
  CUSTOM_MAX_TOKENS_MAX,
  CUSTOM_MODEL_ID_MAX,
  CUSTOM_MODEL_NAME_MAX,
  CUSTOM_PROVIDER_NAME_MAX,
  MAX_CUSTOM_MODELS,
  MAX_CUSTOM_PROVIDERS,
  type CustomApiType,
  type CustomModelInput,
  type CatalogProvider,
} from "@lcr/shared";
import { assertPublicHttpsUrl, guardedFetch, readCappedText, UnsafeUrlError, type LookupFn } from "./url-guard.ts";

// 用户自配的模型服务（ADR D14）。Key 存在 KeyStore 的 my:<id> 下，这里只存服务本身；
// 地址一律过 url-guard 的 https + 内网检查，保存、测试、构建运行时各查一遍。

export class ProviderInputError extends Error {
  readonly code: "custom_provider_invalid" | "custom_provider_limit" | "custom_models_limit";
  constructor(message: string, code: "custom_provider_invalid" | "custom_provider_limit" | "custom_models_limit" = "custom_provider_invalid") {
    super(message);
    this.name = "ProviderInputError";
    this.code = code;
  }
}

export interface CustomProviderRecord {
  id: string;
  name: string;
  api: CustomApiType;
  baseUrl: string;
  models: CustomModelInput[];
  createdAt: number;
  updatedAt: number;
}

export interface CustomProviderDraft {
  name: string;
  api: CustomApiType;
  baseUrl: string;
  key?: string;
  models: CustomModelInput[];
}

interface StoreFile {
  version: 1;
  providers: CustomProviderRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyText(value: unknown, where: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) throw new ProviderInputError(`${where}不能为空`);
  const text = value.trim();
  if (text.length > max) throw new ProviderInputError(`${where}太长了（最多 ${max} 个字）`);
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new ProviderInputError(`${where}里有不能用的字符`);
  return text;
}

function positiveInt(value: unknown, where: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new ProviderInputError(`${where}必须是大于 0 的整数`);
  if (value > max) throw new ProviderInputError(`${where}太大了`);
  return value;
}

function parseModel(raw: unknown, index: number): CustomModelInput {
  const where = `第 ${index + 1} 个模型`;
  if (!isRecord(raw)) throw new ProviderInputError(`${where}的格式不对`);
  const model: CustomModelInput = {
    id: nonEmptyText(raw.id, `${where}的模型 ID`, CUSTOM_MODEL_ID_MAX),
    contextWindow: positiveInt(raw.contextWindow, `${where}的上下文长度`, CUSTOM_CONTEXT_WINDOW_MAX),
    maxTokens: positiveInt(raw.maxTokens, `${where}的最大输出`, CUSTOM_MAX_TOKENS_MAX),
    image: raw.image === true,
    reasoning: raw.reasoning === true,
  };
  if (typeof raw.name === "string" && raw.name.trim()) model.name = raw.name.trim().slice(0, CUSTOM_MODEL_NAME_MAX);
  return model;
}

/**
 * 校验前端提交的表单（不含地址连通性，那个在探测/保存时做）。
 * requireKey 为 true（新建或测试）时必须有 Key。
 */
export function parseCustomProviderDraft(raw: unknown, requireKey: boolean): CustomProviderDraft {
  if (!isRecord(raw)) throw new ProviderInputError("提交的内容格式不对");
  const api = raw.api;
  if (typeof api !== "string" || !(CUSTOM_API_TYPES as readonly string[]).includes(api)) {
    throw new ProviderInputError("请选择接口协议");
  }
  const models = Array.isArray(raw.models) ? raw.models.map(parseModel) : [];
  if (models.length === 0) throw new ProviderInputError("至少填一个模型");
  if (models.length > MAX_CUSTOM_MODELS) {
    throw new ProviderInputError(`一个服务最多填 ${MAX_CUSTOM_MODELS} 个模型`, "custom_models_limit");
  }
  let key: string | undefined;
  if (typeof raw.key === "string" && raw.key.trim()) key = raw.key;
  if (requireKey && !key) throw new ProviderInputError("请填写 Key");
  // Key 的具体格式（8~512 位、不能以 ! 开头、不能含 $）由 KeyStore 在保存时再查一遍。
  return {
    name: nonEmptyText(raw.name, "服务名称", CUSTOM_PROVIDER_NAME_MAX),
    api: api as CustomApiType,
    baseUrl: nonEmptyText(raw.baseUrl, "地址", CUSTOM_BASE_URL_MAX),
    ...(key ? { key } : {}),
    models,
  };
}

export class CustomProviderStore {
  private readonly file: string;
  /** 测试里注入假解析器，避免真的查 DNS。 */
  private readonly lookup?: LookupFn;

  constructor(file: string, options: { lookup?: LookupFn } = {}) {
    this.file = file;
    this.lookup = options.lookup;
  }

  private read(): StoreFile {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, providers: [] };
      throw error;
    }
    const data = JSON.parse(raw) as Partial<StoreFile>; // 解析失败直接抛，和 auth.json 一致
    return { version: 1, providers: Array.isArray(data.providers) ? (data.providers as CustomProviderRecord[]) : [] };
  }

  private write(data: StoreFile): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  list(): CustomProviderRecord[] {
    return this.read().providers;
  }

  /** 新增（existingId 为空）或更新；写进文件的地址是验证过（含 DNS 复查）的规范化地址。 */
  async upsert(draft: CustomProviderDraft, existingId?: string): Promise<CustomProviderRecord> {
    const baseUrl = await assertPublicHttpsUrl(draft.baseUrl, this.lookup ? { lookup: this.lookup } : {});
    const file = this.read();
    const now = Date.now();
    const existing = existingId ? file.providers.find((item) => item.id === existingId) : undefined;
    let record: CustomProviderRecord;
    if (existing) {
      record = { ...existing, name: draft.name, api: draft.api, baseUrl, models: draft.models, updatedAt: now };
    } else {
      if (file.providers.length >= MAX_CUSTOM_PROVIDERS) {
        throw new ProviderInputError(`最多只能添加 ${MAX_CUSTOM_PROVIDERS} 个模型服务`, "custom_provider_limit");
      }
      record = {
        id: `my-${randomBytes(4).toString("hex")}`,
        name: draft.name,
        api: draft.api,
        baseUrl,
        models: draft.models,
        createdAt: now,
        updatedAt: now,
      };
    }
    this.write({ version: 1, providers: existing ? file.providers.map((item) => (item.id === existing.id ? record : item)) : [...file.providers, record] });
    return record;
  }

  remove(id: string): boolean {
    const file = this.read();
    if (!file.providers.some((item) => item.id === id)) return false;
    this.write({ version: 1, providers: file.providers.filter((item) => item.id !== id) });
    return true;
  }
}

/** 把已保存的服务转成系统目录同款的提供方（keyGroup 就是它自己）；地址不可用时返回原因。 */
export async function runtimeProviderOf(record: CustomProviderRecord, lookup?: LookupFn): Promise<{ provider: CatalogProvider } | { error: string }> {
  try {
    const baseUrl = await assertPublicHttpsUrl(record.baseUrl, lookup ? { lookup } : {});
    return {
      provider: {
        id: record.id,
        name: record.name,
        api: record.api,
        baseUrl,
        keyGroup: record.id,
        models: record.models.map((model) => ({
          id: model.id,
          name: model.name ?? model.id,
          input: (model.image ? ["text", "image"] : ["text"]) as ("text" | "image")[],
          reasoning: model.reasoning,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
        })),
      },
    };
  } catch (error) {
    return { error: error instanceof UnsafeUrlError ? error.message : `地址不可用：${error instanceof Error ? error.message : String(error)}` };
  }
}

// ---- 连通性探测：按接口协议发一次最小的请求，2xx 算通过，失败返回给用户看的原因 ----

export type CustomProviderProbe = (input: { api: CustomApiType; baseUrl: string; key: string; modelId: string }, lookup?: LookupFn) => Promise<string | null>;

export const probeCustomProvider: CustomProviderProbe = async (input, lookup?: LookupFn) => {
  let base: string;
  try {
    base = await assertPublicHttpsUrl(input.baseUrl, lookup ? { lookup } : {});
  } catch (error) {
    return error instanceof UnsafeUrlError ? error.message : String(error);
  }
  const url = new URL(`${base}${endpointOf(input.api, input.modelId)}`);
  let response: Response;
  try {
    response = await guardedFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headersFor(input.api, input.key) },
      body: JSON.stringify(payloadFor(input.api, input.modelId)),
    });
  } catch (error) {
    return `连不上：${error instanceof Error ? error.message : String(error)}`;
  }
  if (!response.ok) {
    const snippet = (await readCappedText(response, 500)).trim();
    return `HTTP ${response.status}${snippet ? `：${snippet}` : ""}`;
  }
  await readCappedText(response, 1_048_576); // 成功也只读前 1MB
  return null;
};

// ---- 拉取模型列表（设置页的“导入模型”）：GET <base>/models，只返回 id 和名称 ----

export interface DiscoveredCustomModel {
  id: string;
  name?: string;
}

const MAX_DISCOVERED_MODELS = 1000;

function cleanText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function discoveredFrom(value: unknown): DiscoveredCustomModel | null {
  if (typeof value === "string") return value.trim() ? { id: value.trim() } : null;
  if (!isRecord(value)) return null;
  const rawId = cleanText(value.id) ?? cleanText(value.model) ?? cleanText(value.name);
  if (!rawId) return null;
  const id = (rawId.startsWith("models/") ? rawId.slice("models/".length) : rawId).slice(0, CUSTOM_MODEL_ID_MAX);
  if (!id || /[\u0000-\u001f\u007f]/.test(id)) return null;
  const name = cleanText(value.display_name) ?? cleanText(value.displayName)
    ?? (cleanText(value.id) || cleanText(value.model) ? cleanText(value.name) : undefined);
  return name && name !== id ? { id, name: name.slice(0, CUSTOM_MODEL_NAME_MAX) } : { id };
}

export function parseDiscoveredModels(value: unknown): DiscoveredCustomModel[] {
  let list: unknown[] = [];
  if (Array.isArray(value)) list = value;
  else if (isRecord(value)) {
    for (const key of ["data", "models", "results", "items"]) {
      const candidate = value[key];
      if (Array.isArray(candidate)) { list = candidate; break; }
      if (isRecord(candidate)) { list = Object.values(candidate); break; }
    }
  }
  const seen = new Set<string>();
  const models: DiscoveredCustomModel[] = [];
  for (const item of list) {
    const model = discoveredFrom(item);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
    if (models.length >= MAX_DISCOVERED_MODELS) break;
  }
  return models.sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id, undefined, { numeric: true, sensitivity: "base" }));
}

/** 成功返回模型列表，失败返回给用户看的原因（字符串）。 */
export async function discoverCustomModels(
  input: { api: CustomApiType; baseUrl: string; key: string },
  lookup?: LookupFn,
): Promise<DiscoveredCustomModel[] | string> {
  let base: string;
  try {
    base = await assertPublicHttpsUrl(input.baseUrl, lookup ? { lookup } : {});
  } catch (error) {
    return error instanceof UnsafeUrlError ? error.message : String(error);
  }
  const url = new URL(`${base}/models`);
  if (input.api === "anthropic-messages") url.searchParams.set("limit", "1000");
  if (input.api === "google-generative-ai") url.searchParams.set("pageSize", "1000");
  let response: Response;
  try {
    response = await guardedFetch(url, { method: "GET", headers: headersFor(input.api, input.key) });
  } catch (error) {
    return `连不上：${error instanceof Error ? error.message : String(error)}`;
  }
  if (!response.ok) {
    const snippet = (await readCappedText(response, 500)).trim();
    return `HTTP ${response.status}${snippet ? `：${snippet}` : ""}`;
  }
  try {
    return parseDiscoveredModels(JSON.parse(await readCappedText(response, 4 * 1_048_576)));
  } catch {
    return "返回的不是模型列表";
  }
}

function endpointOf(api: CustomApiType, modelId: string): string {
  switch (api) {
    case "openai-completions":
      return "/chat/completions";
    case "openai-responses":
      return "/responses";
    case "anthropic-messages":
      return "/messages";
    case "google-generative-ai":
      return `/models/${encodeURIComponent(modelId)}:generateContent`;
  }
}

function headersFor(api: CustomApiType, key: string): Record<string, string> {
  switch (api) {
    case "openai-completions":
    case "openai-responses":
      return { authorization: `Bearer ${key}` };
    case "anthropic-messages":
      return { "x-api-key": key, "anthropic-version": "2023-06-01" };
    case "google-generative-ai":
      return { "x-goog-api-key": key };
  }
}

function payloadFor(api: CustomApiType, modelId: string): Record<string, unknown> {
  switch (api) {
    case "openai-completions":
      return { model: modelId, messages: [{ role: "user", content: "hi" }], max_tokens: 8 };
    case "openai-responses":
      return { model: modelId, input: "hi", max_output_tokens: 8 };
    case "anthropic-messages":
      return { model: modelId, messages: [{ role: "user", content: "hi" }], max_tokens: 8 };
    case "google-generative-ai":
      return { contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { maxOutputTokens: 8 } };
  }
}

/** 管理员看的统计：多少用户配了自己的服务、一共几个（不含任何内容）。 */
export function countCustomProviders(usersDir: string): { users: number; providers: number } {
  let names: string[];
  try {
    names = fs.readdirSync(usersDir);
  } catch {
    return { users: 0, providers: 0 };
  }
  let users = 0;
  let providers = 0;
  for (const name of names) {
    if (!name.startsWith("u_")) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(usersDir, name, "agent", "custom-providers.json"), "utf8")) as Partial<StoreFile>;
      const count = Array.isArray(data.providers) ? data.providers.length : 0;
      if (count > 0) {
        users += 1;
        providers += count;
      }
    } catch {
      // 没有这个文件或文件坏了，当作没配
    }
  }
  return { users, providers };
}