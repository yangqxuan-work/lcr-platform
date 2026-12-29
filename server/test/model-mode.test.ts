import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import type { ModelCatalog } from "../src/agent/catalog.ts";
import { createCatalogRuntime, UserAgent } from "../src/agent/user-agent.ts";

const model = (id: string, name = id) => ({ id, name, input: ["text" as const], reasoning: false, contextWindow: 128000, maxTokens: 8192 });
const catalog: ModelCatalog = {
  keyGroups: [{ id: "oneapi", name: "OneAPI" }],
  providers: [
    {
      id: "oneapi",
      name: "OneAPI",
      api: "openai-completions",
      baseUrl: "https://oneapi.invalid/v1",
      keyGroup: "oneapi",
      models: [model("DeepSeek-V4.1-Flash-1214"), model("Kimi K3.2 Flash")],
    },
  ],
  defaults: { provider: "oneapi", model: "DeepSeek-V4.1-Flash-1214", thinkingLevel: "medium" },
};

async function load(usersDir: string, withKey = true) {
  const user = await UserAgent.load(usersDir, "u_modetest1", catalog, {
    testKey: async () => null,
    createRuntime: createCatalogRuntime,
  });
  if (withKey) await user.setKey("oneapi", "sk-test-12345678");
  return user;
}

describe("模型模式（auto / deepseek / kimi）", () => {
  test("默认 auto：用 DeepSeek-V4.1-Flash-1214；选了 kimi 才用 Kimi K3.2 Flash", async () => {
    const user = await load(fs.mkdtempSync(path.join(os.tmpdir(), "lcr-mode-")));
    assert.equal(user.getModelMode(), "auto");
    assert.equal(user.defaultModel()?.id, "DeepSeek-V4.1-Flash-1214");
    assert.equal(user.defaultModel({ provider: "oneapi", modelId: "Kimi K3.2 Flash" })?.id, "DeepSeek-V4.1-Flash-1214", "auto 模式下旧会话里的 Kimi 也换回 DeepSeek");

    user.setModelMode("kimi");
    assert.equal(user.defaultModel()?.id, "Kimi K3.2 Flash");
    assert.equal(user.models().modelMode, "kimi");

    user.setModelMode("deepseek");
    assert.equal(user.defaultModel()?.id, "DeepSeek-V4.1-Flash-1214");
  });

  test("模式记在用户目录里，重新加载后还在；文件坏了就当自动", async () => {
    const usersDir = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-mode-"));
    const user = await load(usersDir);
    user.setModelMode("kimi");
    const file = path.join(user.dirs.agentDir, "model-mode.json");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal((await load(usersDir)).getModelMode(), "kimi");
    fs.writeFileSync(file, '{"mode":"gpt"}');
    assert.equal((await load(usersDir)).getModelMode(), "auto");
    fs.writeFileSync(file, "not json");
    assert.equal((await load(usersDir)).getModelMode(), "auto");
  });

  test("models() 返回当前模式和默认模型；没有 Key 时没有可用模型", async () => {
    const usersDir = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-mode-"));
    const user = await load(usersDir);
    const listed = user.models();
    assert.equal(listed.modelMode, "auto");
    assert.deepEqual(listed.defaultModel, { provider: "oneapi", modelId: "DeepSeek-V4.1-Flash-1214" });
    assert.deepEqual(listed.modelList.map((m) => m.id), ["DeepSeek-V4.1-Flash-1214", "Kimi K3.2 Flash"]);

    const noKey = await UserAgent.load(fs.mkdtempSync(path.join(os.tmpdir(), "lcr-mode-")), "u_modetest2", catalog, {
      testKey: async () => null,
      createRuntime: createCatalogRuntime,
    });
    assert.equal(noKey.defaultModel(), undefined);
    assert.equal(noKey.models().hasAnyKey, false);
  });
});
