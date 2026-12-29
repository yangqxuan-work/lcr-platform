import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuthFailure } from "../src/auth/routes.ts";
import { CustomProviderStore, parseCustomProviderDraft, ProviderInputError, runtimeProviderOf, type CustomProviderRecord } from "../src/agent/custom-providers.ts";
import { UserAgent, type KeyTester, type RuntimeFactory } from "../src/agent/user-agent.ts";
import type { ModelCatalog } from "../src/agent/catalog.ts";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

// 所有地址检查里本来要查的 DNS 都用这一个假解析器：全部解析成公网地址。
const publicLookup = async (): Promise<{ address: string; family: number }[]> => [{ address: "8.8.8.8", family: 4 }];

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "lcr-custom-test-"));
const model = (overrides: Record<string, unknown> = {}) => ({
  id: "claude-sonnet-4",
  contextWindow: 200000,
  maxTokens: 32768,
  image: true,
  reasoning: true,
  ...overrides,
});
const draft = (overrides: Record<string, unknown> = {}) => ({
  name: "我的服务",
  api: "anthropic-messages" as const,
  baseUrl: "https://api.mine.example.com",
  key: "sk-test-1234567890",
  models: [model()],
  ...overrides,
});

test("parseCustomProviderDraft：合法表单、必填项、模型数量上限", () => {
  const parsed = parseCustomProviderDraft(draft(), true);
  assert.equal(parsed.name, "我的服务");
  assert.equal(parsed.key, "sk-test-1234567890");

  for (const overrides of [{ name: "" }, { api: "unsupported" }, { models: [] }, { baseUrl: "" }]) {
    assert.throws(() => parseCustomProviderDraft({ ...draft(), ...overrides }, true), ProviderInputError);
  }
  assert.throws(() => parseCustomProviderDraft(draft({ key: undefined }), true), /Key/);
  // 更新时（requireKey=false）可以不带 Key
  assert.equal(parseCustomProviderDraft(draft({ key: undefined }), false).key, undefined);
  // 模型数量超过上限，错误码是 custom_models_limit
  assert.throws(
    () => parseCustomProviderDraft({ ...draft(), models: Array.from({ length: 21 }, (_, i) => model({ id: `m${i}` })) }, true),
    (error: unknown) => error instanceof ProviderInputError && error.code === "custom_models_limit",
  );
});

test("CustomProviderStore：新增、更新、删除、数量上限", async () => {
  const dir = tmp();
  const store = new CustomProviderStore(path.join(dir, "custom-providers.json"), { lookup: publicLookup });

  const created = await store.upsert(draft());
  assert.match(created.id, /^my-[0-9a-f]{8}$/);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].baseUrl, "https://api.mine.example.com");

  // 更新同一个服务：id 不变，内容变
  const updated = await store.upsert({ ...draft(), name: "新名字", models: [model({ id: "gpt-4o" })] }, created.id);
  assert.equal(updated.id, created.id);
  assert.equal(store.list()[0].name, "新名字");
  assert.equal(store.list()[0].models[0].id, "gpt-4o");

  // 改地址前先校验，内网地址直接拒绝（不写文件）
  await assert.rejects(store.upsert({ ...draft(), baseUrl: "http://127.0.0.1" }, created.id));
  assert.equal(store.list()[0].name, "新名字");

  // 数量上限
  for (let i = 0; i < 4; i++) await store.upsert({ ...draft(), name: `服务${i}` });
  await assert.rejects(
    store.upsert(draft({ name: "第六个" })),
    (error: unknown) => error instanceof ProviderInputError && error.code === "custom_provider_limit",
  );

  assert.equal(store.remove(created.id), true);
  assert.equal(store.remove(created.id), false);
  assert.equal(store.list().length, 4);
});

test("runtimeProviderOf：服务转成目录提供方，地址不可用时给出原因", async () => {
  const record: CustomProviderRecord = {
    id: "my-abc12345",
    name: "我的服务",
    api: "openai-completions",
    baseUrl: "https://api.mine.example.com/v1",
    models: [model()],
    createdAt: 1,
    updatedAt: 1,
  };
  const result = await runtimeProviderOf(record, publicLookup);
  assert.ok("provider" in result);
  assert.equal(result.provider.id, "my-abc12345");
  assert.equal(result.provider.keyGroup, "my-abc12345");
  assert.equal(result.provider.baseUrl, "https://api.mine.example.com/v1");
  assert.deepEqual(result.provider.models[0].input, ["text", "image"]);

  const bad = await runtimeProviderOf({ ...record, baseUrl: "http://127.0.0.1" }, publicLookup);
  assert.ok("error" in bad);
  assert.match(bad.error, /内网|https/);
});

// ---- UserAgent 集成：保存/删除自配服务要重建运行时（合并目录 + 应用 Key）----

const systemCatalog: ModelCatalog = {
  keyGroups: [{ id: "sys", name: "系统" }],
  providers: [
    { id: "sys-1", name: "系统模型", api: "openai-completions", baseUrl: "https://sys.example.com/v1", keyGroup: "sys", models: [{ id: "m1", name: "M1", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 8192 }] },
  ],
  defaults: { provider: "sys-1", model: "m1", thinkingLevel: "off" },
};

function makeHarness(tmpDir: string) {
  const usersDir = path.join(tmpDir, "users");
  const apikeys = new Set<string>();
  let lastCatalog: ModelCatalog | undefined;
  const createRuntime: RuntimeFactory = async (catalog) => {
    lastCatalog = catalog;
    apikeys.clear(); // 新运行时从零开始，键全部重新应用
    const apiKeys = apikeys;
    return {
      async registerProvider() {},
      async refresh() {},
      setRuntimeApiKey: async (id: string) => void apiKeys.add(id),
      removeRuntimeApiKey: async (id: string) => void apiKeys.delete(id),
      hasConfiguredAuth: (id: string) => apiKeys.has(id),
      getModel: () => undefined,
    } as unknown as ModelRuntime;
  };
  const testKey: KeyTester = async () => "测试里不调用";
  const userP = UserAgent.load(usersDir, "u_testuser123", systemCatalog, { testKey, createRuntime, customProbe: async () => null, lookup: publicLookup });
  return { usersDir, apikeys, userP, catalog: () => lastCatalog };
}

test("保存自配服务后，运行时目录里合并了它，Key 也应用了；删除后恢复", async () => {
  const { usersDir, apikeys, userP, catalog } = makeHarness(tmp());
  const user = await userP;
  const authFile = path.join(usersDir, "u_testuser123", "agent", "auth.json");

  // 系统模型有目录没有 Key；保存自配服务后自配的 Key 生效，目录里出现 my- 服务
  await user.saveCustomProvider(draft());
  const merged = catalog()!;
  const custom = merged.providers.find((item) => item.id.startsWith("my-"));
  assert.ok(custom, "合并目录里应该出现自配服务");
  assert.equal(custom.keyGroup, custom.id);
  assert.equal(merged.providers.length, 2);
  assert.deepEqual(custom.models[0].input, ["text", "image"]);
  assert.ok(apikeys.has(custom.id), "自配服务的 Key 应该应用到运行时");
  assert.equal(user.hasAnyKey(), true);
  assert.ok(JSON.parse(fs.readFileSync(authFile, "utf8")).keys[`my:${custom.id}`]);

  const summaries = await user.customSummaries();
  assert.equal(summaries[0].key.configured, true);
  assert.equal(summaries[0].key.last4, "7890");
  assert.equal(summaries[0].models[0].id, "claude-sonnet-4");

  // 删除后：目录回到只有系统模型，Key 也清掉
  await user.deleteCustomProvider(custom.id);
  assert.equal(catalog()!.providers.length, 1);
  assert.equal(apikeys.has(custom.id), false);
  assert.equal(JSON.parse(fs.readFileSync(authFile, "utf8")).keys[`my:${custom.id}`], undefined);
});

test("探测失败不保存；删除不存在的服务返回 404", async () => {
  const { userP } = makeHarness(tmp());
  const user = await userP;
  const failing = await UserAgent.load(path.join(tmp(), "users"), "u_failuser12", systemCatalog, {
    testKey: async () => null,
    createRuntime: async (catalog) => {
      void catalog;
      return {
        async registerProvider() {},
        async refresh() {},
        setRuntimeApiKey: async () => {},
        removeRuntimeApiKey: async () => {},
        hasConfiguredAuth: () => false,
        getModel: () => undefined,
      } as unknown as ModelRuntime;
    },
    customProbe: async () => "HTTP 401：Key 不对",
    lookup: publicLookup,
  });
  await assert.rejects(
    failing.saveCustomProvider(draft()),
    (error: unknown) => error instanceof AuthFailure && error.code === "provider_test_failed",
  );
  await assert.rejects(
    user.deleteCustomProvider("my-00000000"),
    (error: unknown) => error instanceof AuthFailure && error.code === "custom_provider_not_found",
  );
});