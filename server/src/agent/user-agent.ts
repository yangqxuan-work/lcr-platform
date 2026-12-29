import path from "node:path";
import fs from "node:fs";
import { InMemoryCredentialStore, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { isModelMode, type CustomApiType, type CustomModelInput, type CustomProviderSummary, type KeyGroupSummary, type ModelMode, type ModelOption, type ModelsResponse } from "@lcr/shared";
import { AuthFailure } from "../auth/routes.ts";
import { findCatalogModel, providersInGroup, registerCatalog, type ModelCatalog } from "./catalog.ts";
import {
  CustomProviderStore,
  discoverCustomModels,
  parseCustomProviderDraft,
  probeCustomProvider,
  runtimeProviderOf,
  type CustomProviderProbe,
  type DiscoveredCustomModel,
} from "./custom-providers.ts";
import { InvalidApiKey, KeyStore, normalizeApiKey } from "./keys.ts";
import { ensureUserDirs, type UserDirs } from "./user-dirs.ts";
import type { LookupFn } from "./url-guard.ts";

// 每个用户自己的模型运行时（ADR D5、D14）：系统目录 + 这个用户自配的服务，
// Key 只来自这个用户填的值，放在内存里的凭据表，不读写 Pi 的 auth.json，也不读环境变量。

/** 用一把候选 Key 试调一次模型。成功返回 null，失败返回给销售看的原因。 */
export type KeyTester = (runtime: ModelRuntime, provider: string, modelId: string) => Promise<string | null>;

/** 按目录建一个空凭据的运行时。测试里换成带假模型的版本。 */
export type RuntimeFactory = (catalog: ModelCatalog) => Promise<ModelRuntime>;

const KEY_TEST_TIMEOUT_MS = 20_000;

export const defaultKeyTester: KeyTester = async (runtime, provider, modelId) => {
  const model = runtime.getModel(provider, modelId);
  if (!model) return "模型目录里找不到用来测试的模型";
  try {
    const reply = await runtime.completeSimple(
      model,
      { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
      { maxTokens: 16, signal: AbortSignal.timeout(KEY_TEST_TIMEOUT_MS) },
    );
    if (reply.stopReason === "error" || reply.stopReason === "aborted") return reply.errorMessage || "模型服务没有正常回复";
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

export const createCatalogRuntime: RuntimeFactory = async (catalog) => {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
  });
  registerCatalog(runtime, catalog);
  // registerProvider 里的刷新是异步的，等它做完再设 Key，否则可用状态会被旧结果覆盖。
  await runtime.refresh({ allowNetwork: false });
  return runtime;
};

export interface UserAgentServices {
  testKey: KeyTester;
  createRuntime: RuntimeFactory;
  /** 自配服务连通性探测，测试里可以换成不联网的版本。 */
  customProbe?: CustomProviderProbe;
  /** 测试里注入假解析器，避免真的查 DNS。 */
  lookup?: LookupFn;
  /** 后台下架的模型（「服务/模型」），不在传入的目录里。 */
  delisted?: ReadonlySet<string>;
}

export class UserAgent {
  readonly userId: string;
  readonly dirs: UserDirs;
  runtime!: ModelRuntime;
  /** 管理员维护的系统目录（只读）。 */
  private readonly catalog: ModelCatalog;
  /** 当前生效的目录：系统目录 + 这个用户自己的服务，改动后重建。 */
  private active: ModelCatalog;
  private readonly custom: CustomProviderStore;
  private readonly keys: KeyStore;
  private readonly services: UserAgentServices;
  private readonly probe: CustomProviderProbe;
  private readonly lookup?: LookupFn;
  /** 保存自配服务时串行化：先写文件再重建运行时，避免两个请求互相干扰。 */
  private opQueue: Promise<void> = Promise.resolve();
  private modelMode: ModelMode;
  private readonly modelModeFile: string;

  private constructor(userId: string, dirs: UserDirs, catalog: ModelCatalog, services: UserAgentServices) {
    this.userId = userId;
    this.dirs = dirs;
    this.catalog = catalog;
    this.active = catalog;
    this.custom = new CustomProviderStore(path.join(dirs.agentDir, "custom-providers.json"), services.lookup ? { lookup: services.lookup } : {});
    this.keys = new KeyStore(dirs.authFile);
    this.services = services;
    this.lookup = services.lookup;
    this.probe = services.customProbe ?? ((input) => probeCustomProvider(input, this.lookup));
    this.modelModeFile = path.join(dirs.agentDir, "model-mode.json");
    this.modelMode = this.readModelMode();
  }

  static async load(usersDir: string, userId: string, catalog: ModelCatalog, services: UserAgentServices): Promise<UserAgent> {
    const dirs = ensureUserDirs(usersDir, userId);
    const user = new UserAgent(userId, dirs, catalog, services);
    await user.reloadRuntime();
    return user;
  }

  private readModelMode(): ModelMode {
    try {
      const mode = (JSON.parse(fs.readFileSync(this.modelModeFile, "utf8")) as { mode?: unknown }).mode;
      if (isModelMode(mode)) return mode;
    } catch {
      // 没存过或文件坏了：当作自动。
    }
    return "auto";
  }

  getModelMode(): ModelMode {
    return this.modelMode;
  }

  /** 记住用户选的模式，下次新会话沿用。 */
  setModelMode(mode: ModelMode): void {
    const temp = `${this.modelModeFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ mode }) + "\n", { mode: 0o600 });
    fs.renameSync(temp, this.modelModeFile);
    this.modelMode = mode;
  }

  /** 系统目录 + 这个用户的全部服务合成一份生效目录；地址不可用的服务跳过，不影响其他模型。 */
  private async buildMerged(): Promise<ModelCatalog> {
    const providers = [...this.catalog.providers];
    for (const record of this.custom.list()) {
      const result = await runtimeProviderOf(record, this.lookup);
      if ("provider" in result) providers.push(result.provider);
    }
    return { ...this.catalog, providers };
  }

  /** 按当前生效目录重建运行时，把保存过的 Key 全部重新应用。 */
  private async reloadRuntime(): Promise<void> {
    this.active = await this.buildMerged();
    this.runtime = await this.services.createRuntime(this.active);
    for (const [storeKey, key] of Object.entries(this.keys.all())) {
      if (storeKey.startsWith("my:")) {
        const providerId = storeKey.slice(3);
        if (this.active.providers.some((provider) => provider.id === providerId)) {
          await this.runtime.setRuntimeApiKey(providerId, key);
        }
      } else {
        await this.applyKey(storeKey, key);
      }
    }
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn, fn);
    this.opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async applyKey(groupId: string, key: string | undefined): Promise<void> {
    for (const provider of providersInGroup(this.catalog, groupId)) {
      if (key) await this.runtime.setRuntimeApiKey(provider.id, key);
      else await this.runtime.removeRuntimeApiKey(provider.id);
    }
  }

  private group(groupId: string) {
    const group = this.catalog.keyGroups.find((item) => item.id === groupId);
    if (!group || providersInGroup(this.catalog, groupId).length === 0) throw new AuthFailure(404, "key_group_not_found");
    return group;
  }

  keySummaries(): KeyGroupSummary[] {
    return this.catalog.keyGroups
      .filter((group) => providersInGroup(this.catalog, group.id).length > 0)
      .map((group) => this.groupSummary(group));
  }

  private groupSummary(group: { id: string; name: string; hint?: string }): KeyGroupSummary {
    const modelCount = providersInGroup(this.catalog, group.id).reduce((sum, provider) => sum + provider.models.length, 0);
    return { id: group.id, name: group.name, ...(group.hint ? { hint: group.hint } : {}), modelCount, ...this.keys.summary(group.id) };
  }

  /** 先用候选 Key 在一个临时运行时里试调，成功才保存，失败不影响已有的 Key。 */
  async setKey(groupId: string, rawKey: unknown): Promise<KeyGroupSummary> {
    const group = this.group(groupId);
    let key: string;
    try {
      key = normalizeApiKey(rawKey);
    } catch (error) {
      if (error instanceof InvalidApiKey) throw new AuthFailure(400, "invalid_api_key", undefined, { message: error.message });
      throw error;
    }
    const target = this.testTarget(groupId);
    const probe = await this.services.createRuntime(this.catalog);
    await probe.setRuntimeApiKey(target.provider, key);
    const failure = await this.services.testKey(probe, target.provider, target.modelId);
    if (failure) throw new AuthFailure(400, "key_test_failed", undefined, { message: failure.slice(0, 300) });
    this.keys.set(groupId, key);
    await this.applyKey(groupId, key);
    return this.groupSummary(group);
  }

  async deleteKey(groupId: string): Promise<void> {
    this.group(groupId);
    this.keys.delete(groupId);
    await this.applyKey(groupId, undefined);
  }

  // ---- 用户自己的模型服务（ADR D14）----

  /** 当前用户自配的服务（不含 Key，只有有没有、末四位和更新时间）。 */
  async customSummaries(): Promise<CustomProviderSummary[]> {
    const summaries: CustomProviderSummary[] = [];
    for (const record of this.custom.list()) {
      const result = await runtimeProviderOf(record, this.lookup);
      const stored = this.keys.summary(`my:${record.id}`);
      summaries.push({
        id: record.id,
        name: record.name,
        api: record.api,
        baseUrl: record.baseUrl,
        key: stored,
        models: record.models,
        updatedAt: record.updatedAt,
        ...("error" in result ? { unavailableReason: result.error } : {}),
      });
    }
    return summaries;
  }

  /** 只探测不保存：Key 不对、地址不通都会给出原因。测已保存的服务时没填 Key 就用保存的那把。 */
  async testCustomProvider(raw: unknown, existingId?: string): Promise<void> {
    if (existingId !== undefined && !this.custom.list().some((record) => record.id === existingId)) {
      throw new AuthFailure(404, "custom_provider_not_found");
    }
    const draft = parseCustomProviderDraft(raw, existingId === undefined);
    const key = draft.key || (existingId !== undefined ? this.keys.get(`my:${existingId}`) : undefined);
    if (!key) throw new AuthFailure(400, "invalid_api_key", undefined, { message: "请填写 API Key" });
    await this.assertProbe({ ...draft, key });
  }

  /** 拉取服务的模型列表；没填 Key 时用已保存服务的 Key。 */
  async discoverCustomModels(input: { api: CustomApiType; baseUrl: string; key?: string }, existingId?: string): Promise<DiscoveredCustomModel[]> {
    if (existingId !== undefined && !this.custom.list().some((record) => record.id === existingId)) {
      throw new AuthFailure(404, "custom_provider_not_found");
    }
    const key = input.key?.trim() ? input.key : existingId !== undefined ? this.keys.get(`my:${existingId}`) : undefined;
    if (!key) throw new AuthFailure(400, "invalid_api_key", undefined, { message: "请填写 API Key" });
    const result = await discoverCustomModels({ api: input.api, baseUrl: input.baseUrl, key }, this.lookup);
    if (typeof result === "string") throw new AuthFailure(400, "provider_test_failed", undefined, { message: result.slice(0, 300) });
    return result;
  }

  private async assertProbe(draft: { api: CustomApiType; baseUrl: string; key?: string; models: CustomModelInput[] }): Promise<void> {
    const failure = await this.probe({ api: draft.api, baseUrl: draft.baseUrl, key: draft.key ?? "", modelId: draft.models[0].id });
    if (failure) throw new AuthFailure(400, "provider_test_failed", undefined, { message: failure.slice(0, 300) });
  }

  /**
   * 新增（existingId 为空）或更新一个自配服务。填了 Key 就先探测再保存，
   * 探测失败不影响已保存的内容；保存后重建运行时，新的模型立刻可以选。
   */
  async saveCustomProvider(raw: unknown, existingId?: string): Promise<string> {
    const draft = parseCustomProviderDraft(raw, existingId === undefined);
    if (draft.key) await this.assertProbe(draft);
    return this.locked(async () => {
      const record = await this.custom.upsert(draft, existingId);
      if (draft.key) this.keys.set(`my:${record.id}`, draft.key);
      await this.reloadRuntime();
      return record.id;
    });
  }

  async deleteCustomProvider(id: string): Promise<void> {
    await this.locked(async () => {
      if (!this.custom.remove(id)) throw new AuthFailure(404, "custom_provider_not_found");
      this.keys.delete(`my:${id}`);
      await this.reloadRuntime();
    });
  }

  /** 默认模型在这个组里就用它测试，否则用组里第一个模型。 */
  private testTarget(groupId: string): { provider: string; modelId: string } {
    const { defaults } = this.catalog;
    const defaultProvider = this.catalog.providers.find((provider) => provider.id === defaults.provider);
    if (defaultProvider?.keyGroup === groupId) return { provider: defaults.provider, modelId: defaults.model };
    const provider = providersInGroup(this.catalog, groupId)[0];
    return { provider: provider.id, modelId: provider.models[0].id };
  }

  /** 目录里有、并且这个用户填了对应 Key 的模型才能用。 */
  isUsable(provider: string, modelId: string): boolean {
    return Boolean(findCatalogModel(this.active, provider, modelId)) && this.runtime.hasConfiguredAuth(provider);
  }

  /** 后台下架了的模型：目录里还留着配置，用户不能再用。 */
  isDelisted(provider: string, modelId: string): boolean {
    return this.services.delisted?.has(`${provider}/${modelId}`) ?? false;
  }

  hasAnyKey(): boolean {
    return this.active.providers.some((provider) => this.runtime.hasConfiguredAuth(provider.id));
  }

  /** 只接受目录里的模型；下架的返回 model_delisted，其余不在目录里的返回 model_not_found，没填 Key 返回 no_api_key。 */
  resolveModel(provider: string, modelId: string) {
    const model = findCatalogModel(this.active, provider, modelId) ? this.runtime.getModel(provider, modelId) : undefined;
    if (!model) throw new AuthFailure(400, this.isDelisted(provider, modelId) ? "model_delisted" : "model_not_found");
    if (!this.runtime.hasConfiguredAuth(provider)) throw new AuthFailure(400, "no_api_key");
    return model;
  }

  /** 对话可用的候选模型：目录里配置了且这个用户有对应 Key。 */
  private chatCandidates(): Array<{ provider: string; modelId: string }> {
    const candidates: Array<{ provider: string; modelId: string }> = [];
    for (const provider of this.active.providers) {
      if (!this.runtime.hasConfiguredAuth(provider.id)) continue;
      for (const model of provider.models) candidates.push({ provider: provider.id, modelId: model.id });
    }
    return candidates;
  }

  /**
   * 对话用的模型。auto 模式默认用 DeepSeek-V4.1-Flash-1214，只有用户明确选了 Kimi 才用 Kimi；
   * 选中的系列用不了（没 Key、已下架）就退回全部候选，不报错。
   * keep 是这个会话已经在用的模型：还在范围内就沿用，同一个会话不换模型。
   */
  defaultModel(keep?: { provider: string; modelId: string } | null) {
    const candidates = this.chatCandidates();
    const family = this.modelMode === "auto" ? "deepseek" : this.modelMode;
    const matched = candidates.filter((entry) => entry.modelId.toLowerCase().includes(family));
    const pool = matched.length ? matched : candidates;
    const kept = keep && pool.find((entry) => entry.provider === keep.provider && entry.modelId === keep.modelId);
    const picked = kept || pool[0];
    return picked ? this.runtime.getModel(picked.provider, picked.modelId) : undefined;
  }

  models(): ModelsResponse {
    const modelList: ModelOption[] = [];
    const thinkingLevels: Record<string, string[]> = {};
    for (const provider of this.active.providers) {
      if (!this.runtime.hasConfiguredAuth(provider.id)) continue;
      for (const item of provider.models) {
        const model = this.runtime.getModel(provider.id, item.id);
        if (!model) continue;
        modelList.push({
          id: item.id,
          name: item.name,
          provider: provider.id,
          input: item.input,
          ...(item.description ? { description: item.description } : {}),
          ...(item.rate !== undefined ? { rate: item.rate } : {}),
        });
        thinkingLevels[`${provider.id}/${item.id}`] = getSupportedThinkingLevels(model);
      }
    }
    const { defaults } = this.active;
    const chosen = this.defaultModel();
    const defaultModel = chosen
      ? { provider: chosen.provider, modelId: chosen.id }
      : this.isUsable(defaults.provider, defaults.model)
        ? { provider: defaults.provider, modelId: defaults.model }
        : modelList[0]
          ? { provider: modelList[0].provider, modelId: modelList[0].id }
          : null;
    return { modelList, modelMode: this.modelMode, defaultModel, defaultThinkingLevel: defaults.thinkingLevel, thinkingLevels, hasAnyKey: modelList.length > 0 };
  }
}
