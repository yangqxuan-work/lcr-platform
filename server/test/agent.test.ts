import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import { bootstrapAgentEnv, isSecretEnvName } from "../src/agent/bootstrap.ts";
import type { ModelCatalog } from "../src/agent/catalog.ts";
import type { KeyTester, RuntimeFactory } from "../src/agent/user-agent.ts";
import type { AgentEventLike } from "../src/agent/wire.ts";
import { createFakeErf, DOCS, QUERY_TEXT } from "./fake-erf.ts";

// Pi 在加载时读环境变量，所以先在临时目录里准备好环境，再动态导入用到 Pi 的模块。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-agent-test-"));
const systemDir = path.join(tmp, "system");
const usersDir = path.join(tmp, "users");
fs.mkdirSync(systemDir, { recursive: true });
process.env.LCR_TEST_API_KEY = "should-be-removed";
bootstrapAgentEnv(systemDir);

const { buildApp } = await import("../src/app.ts");
const { hashPassword } = await import("../src/auth/crypto.ts");
const { SESSION_COOKIE } = await import("../src/auth/routes.ts");
const { insertUser } = await import("../src/auth/store.ts");
const { loadConfig } = await import("../src/config.ts");
const { openDatabase } = await import("../src/db.ts");
const { delistedModels, liveCatalog, parseCatalog, registerCatalog } = await import("../src/agent/catalog.ts");
const { PathDenied, PathGuard, resolveToolPath } = await import("../src/agent/path-guard.ts");
const { AgentRegistry } = await import("../src/agent/registry.ts");
const { closeAllAgentEventStreams } = await import("../src/agent/sse.ts");
const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { InMemoryCredentialStore, Type, fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");

const PASSWORD = "correct-horse-battery";
const ORIGIN = "http://localhost";
const NOW = new Date(2026, 9, 17, 9, 0, 0);

// 假模型（faux）不需要 Key；acme 是一个要填 Key 的普通提供方，用来测 Key 和"没填 Key"。
const faux = fauxProvider();
const catalog: ModelCatalog = {
  keyGroups: [{ id: "faux", name: "测试模型" }, { id: "acme", name: "Acme", hint: "到 Acme 控制台申请" }],
  providers: [
    {
      id: "faux", name: "Faux", api: "faux", baseUrl: "http://faux.invalid", keyGroup: "faux",
      models: [{ id: "faux-1", name: "Faux 1", input: ["text", "image"], reasoning: false, contextWindow: 128000, maxTokens: 8192 }],
    },
    {
      id: "acme", name: "Acme", api: "openai-completions", baseUrl: "https://acme.invalid/v1", keyGroup: "acme",
      models: [
        { id: "acme-1", name: "Acme 1", input: ["text"], reasoning: true, contextWindow: 128000, maxTokens: 8192 },
        // 像 Opus 5.5 那样不能关掉思考的模型。
        { id: "acme-2", name: "Acme 2", input: ["text"], reasoning: true, contextWindow: 128000, maxTokens: 8192, thinkingLevelMap: { off: null, minimal: null } },
      ],
    },
  ],
  defaults: { provider: "faux", model: "faux-1", thinkingLevel: "off" },
};

const createRuntime: RuntimeFactory = async (source) => {
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false });
  registerCatalog(runtime, { ...source, providers: source.providers.filter((provider) => provider.id !== "faux") });
  runtime.registerNativeProvider(faux.provider);
  await runtime.refresh({ allowNetwork: false });
  return runtime;
};

/** 试调 Key 的结果由测试指定：null 表示成功。 */
let keyTestResult: string | null = null;
const keyTests: { provider: string; modelId: string }[] = [];
const testKey: KeyTester = async (_runtime, provider, modelId) => {
  keyTests.push({ provider, modelId });
  return keyTestResult;
};

// 主 Agent 能看到的工具：四个文件工具和七个类案检索工具，包含缓存关键句工具。
const MAIN_TOOLS = ["read", "ls", "write", "edit", "erf_search_cases", "erf_read_context", "erf_read_case", "erf_get_evidence", "erf_submit_comparison", "erf_make_report", "erf_record_feedback"];
const erf = createFakeErf();

const config = {
  ...loadConfig({}),
  webDistDir: "/nonexistent",
  adminDistDir: "/nonexistent",
  dataDir: tmp,
  systemDir,
  usersDir,
};
const db = openDatabase(":memory:");
const registry = new AgentRegistry({ config, catalog, db, erf, testKey, createRuntime, now: () => NOW });
const app: FastifyInstance = await buildApp({ db, config, agent: registry, erf });

after(async () => {
  closeAllAgentEventStreams();
  await registry.disposeAll();
  await app.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function call(options: InjectOptions & { cookie?: string }) {
  const { cookie, headers, ...rest } = options;
  return app.inject({
    ...rest,
    headers: { origin: ORIGIN, ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...headers },
  });
}

async function addUser(email: string) {
  return insertUser(db, { email, displayName: email.split("@")[0], passwordHash: await hashPassword(PASSWORD), role: "user", status: "active" });
}

async function login(email: string): Promise<string> {
  const response = await call({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
  assert.equal(response.statusCode, 200, response.body);
  return response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)!.value;
}

/** 新建一个销售并登录。 */
async function salesUser(email: string) {
  const user = await addUser(email);
  return { user, cookie: await login(email) };
}

const alice = await salesUser("alice@example.com");
const bob = await salesUser("bob@example.com");

function workspaceOf(userId: string): string {
  return path.join(usersDir, userId, "workspace");
}

/** 等会话把这一轮跑完。 */
async function waitIdle(cookie: string, id: string) {
  for (let i = 0; i < 250; i++) {
    const body = (await call({ method: "GET", url: `/api/agent/${id}`, cookie })).json();
    if (!body.running || (!body.state.isStreaming && !body.state.isPromptRunning)) return body;
    await sleep(20);
  }
  throw new Error("会话一直没有跑完");
}

async function newSession(cookie: string, payload: Record<string, unknown> = {}): Promise<string> {
  const response = await call({ method: "POST", url: "/api/agent/new", cookie, payload });
  assert.equal(response.statusCode, 200, response.body);
  return response.json().sessionId;
}

async function prompt(cookie: string, id: string, message: string) {
  const response = await call({ method: "POST", url: `/api/agent/${id}`, cookie, payload: { type: "prompt", message } });
  assert.equal(response.statusCode, 200, response.body);
  await waitIdle(cookie, id);
}

function textOf(content: string | { type: string; text?: string }[]): string {
  return typeof content === "string" ? content : content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** 模型这一轮看到的系统提示词（含各个分节）。 */
function systemTextOf(messages: Message[]): string {
  return messages
    .flatMap((message) => (message.role === "system" ? [textOf(message.content), ...Object.values(message.sections ?? {})] : []))
    .join("\n");
}

/** 模型这一轮能用的工具。 */
function toolNamesOf(messages: Message[]): string[] {
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
  }
  return [...names].sort();
}

function lastUserTextOf(messages: Message[]): string {
  const user = messages.filter((message) => message.role === "user").at(-1);
  return user ? textOf(user.content) : "";
}

function toolResultsOf(messages: Message[]): Map<string, { isError: boolean; text: string }> {
  const results = new Map<string, { isError: boolean; text: string }>();
  for (const message of messages) {
    if (message.role === "toolResult") results.set(message.toolCallId, { isError: message.isError, text: textOf(message.content) });
  }
  return results;
}

function toolCallsReply(calls: ToolCall[]) {
  return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

describe("启动环境", () => {
  test("清掉密钥类环境变量，Pi 只用服务自己的目录", () => {
    assert.equal(process.env.LCR_TEST_API_KEY, undefined);
    assert.deepEqual(Object.keys(process.env).filter(isSecretEnvName), []);
    assert.equal(process.env.PI_CODING_AGENT_DIR, path.join(systemDir, "pi"));
    assert.equal(process.env.PI_OFFLINE, "1");
    assert.equal(process.env.PI_TELEMETRY, "0");
    assert.equal(fs.statSync(path.join(systemDir, "pi", "web-search.json")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(systemDir).mode & 0o777, 0o700);
  });
});

describe("路径白名单", () => {
  const root = path.join(tmp, "guard");
  const skill = path.join(root, "skill");
  const workspace = path.join(root, "workspace");
  const reports = path.join(workspace, "reports");
  const outside = path.join(root, "outside");
  for (const dir of [skill, reports, outside]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  fs.writeFileSync(path.join(skill, "SKILL.md"), "skill");
  fs.symlinkSync(outside, path.join(workspace, "link"));
  fs.symlinkSync(path.join(outside, "new.txt"), path.join(reports, "dangling.md"));
  const guard = new PathGuard({ read: [skill, workspace], write: [reports] });

  test("能读技能目录和工作目录，只能写 reports", async () => {
    assert.ok(await guard.checkRead(path.join(skill, "SKILL.md")));
    assert.ok(await guard.checkRead(path.join(workspace, "notes.md")));
    assert.ok(await guard.checkWrite(path.join(reports, "新报告", "a.md")));
    await assert.rejects(guard.checkWrite(path.join(workspace, "notes.md")), PathDenied);
    await assert.rejects(guard.checkWrite(path.join(skill, "SKILL.md")), PathDenied);
  });

  test("拒绝越界路径、符号链接和悬空链接", async () => {
    await assert.rejects(guard.checkRead(path.join(workspace, "..", "outside", "secret.txt")), PathDenied);
    await assert.rejects(guard.checkRead(path.join(workspace, "link", "secret.txt")), PathDenied);
    await assert.rejects(guard.checkWrite(path.join(reports, "dangling.md")), PathDenied);
    await assert.rejects(guard.checkRead("relative/path.md"), PathDenied);
    await assert.rejects(guard.checkRead(resolveToolPath("~/.ssh/id_rsa", workspace)), PathDenied);
    await assert.rejects(guard.checkRead(resolveToolPath("@/etc/hosts", workspace)), PathDenied);
    assert.equal(fs.existsSync(path.join(outside, "new.txt")), false);
  });
});

describe("模型 Key", () => {
  test("没登录不能访问对话接口", async () => {
    for (const url of ["/api/models", "/api/me/keys", "/api/sessions", "/api/agent/running"]) {
      assert.equal((await call({ method: "GET", url })).statusCode, 401, url);
    }
  });

  test("列出 Key 组，一开始都没填", async () => {
    const body = (await call({ method: "GET", url: "/api/me/keys", cookie: alice.cookie })).json();
    assert.deepEqual(body.groups.map((group: { id: string; configured: boolean }) => [group.id, group.configured]), [["faux", false], ["acme", false]]);
    assert.equal(body.groups[1].hint, "到 Acme 控制台申请");
  });

  test("拒绝格式不对的 Key 和不存在的组", async () => {
    for (const key of ["short", "!cat /etc/passwd", "sk-$OPENAI_API_KEY", "sk-with space-123"]) {
      const response = await call({ method: "PUT", url: "/api/me/keys/acme", cookie: alice.cookie, payload: { key } });
      assert.equal(response.statusCode, 400, key);
      assert.equal(response.json().error, "invalid_api_key");
    }
    const missing = await call({ method: "PUT", url: "/api/me/keys/nope", cookie: alice.cookie, payload: { key: "sk-acme-12345678" } });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error, "key_group_not_found");
  });

  test("试调失败不保存", async () => {
    keyTestResult = "401 Unauthorized";
    const response = await call({ method: "PUT", url: "/api/me/keys/acme", cookie: alice.cookie, payload: { key: "sk-acme-bad-0000" } });
    keyTestResult = null;
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: "key_test_failed", message: "401 Unauthorized" });
    assert.deepEqual(keyTests.at(-1), { provider: "acme", modelId: "acme-1" });
    assert.equal(fs.existsSync(path.join(usersDir, alice.user.id, "agent", "auth.json")), false);
  });

  test("试调成功后保存，只返回末四位，模型列表里出现", async () => {
    const response = await call({ method: "PUT", url: "/api/me/keys/acme", cookie: alice.cookie, payload: { key: "  sk-acme-12345678  " } });
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json();
    assert.equal(body.configured, true);
    assert.equal(body.last4, "5678");
    assert.ok(!response.body.includes("sk-acme"));

    const file = path.join(usersDir, alice.user.id, "agent", "auth.json");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(usersDir, alice.user.id)).mode & 0o777, 0o700);

    const models = (await call({ method: "GET", url: "/api/models", cookie: alice.cookie })).json();
    assert.ok(models.modelList.some((model: { provider: string }) => model.provider === "acme"));
    assert.ok(models.thinkingLevels["acme/acme-1"].length > 1);
    assert.ok(models.thinkingLevels["acme/acme-1"].includes("off"));
    assert.ok(!models.thinkingLevels["acme/acme-2"].includes("off"));
    assert.ok(!models.thinkingLevels["acme/acme-2"].includes("minimal"));
    assert.ok(models.thinkingLevels["acme/acme-2"].includes("high"));

    const rows = db.prepare("SELECT type, user_id, detail FROM audit_events WHERE type = 'user.set_api_key'").all() as { type: string; user_id: string; detail: string }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, alice.user.id);
    assert.deepEqual(JSON.parse(rows[0].detail), { groupId: "acme" });
  });

  test("别人的 Key 不会出现在自己的模型列表里", async () => {
    const models = (await call({ method: "GET", url: "/api/models", cookie: bob.cookie })).json();
    assert.deepEqual(models.modelList.map((model: { provider: string; id: string }) => `${model.provider}/${model.id}`), ["faux/faux-1"]);
    assert.deepEqual(models.defaultModel, { provider: "faux", modelId: "faux-1" });
    const keys = (await call({ method: "GET", url: "/api/me/keys", cookie: bob.cookie })).json();
    assert.equal(keys.groups.find((group: { id: string }) => group.id === "acme").configured, false);
  });

  test("删除 Key 后模型不可用", async () => {
    const response = await call({ method: "DELETE", url: "/api/me/keys/acme", cookie: alice.cookie });
    assert.equal(response.statusCode, 200);
    const models = (await call({ method: "GET", url: "/api/models", cookie: alice.cookie })).json();
    assert.ok(!models.modelList.some((model: { provider: string }) => model.provider === "acme"));
    const rows = db.prepare("SELECT detail FROM audit_events WHERE type = 'user.delete_api_key'").all() as { detail: string }[];
    assert.deepEqual(rows.map((row) => JSON.parse(row.detail)), [{ groupId: "acme" }]);
  });
});

describe("只能用目录里的模型", () => {
  test("目录里的思考档位映射写错了直接报错", () => {
    const withMap = (thinkingLevelMap: unknown) => ({
      keyGroups: [{ id: "g", name: "G" }],
      providers: [{ id: "p", api: "anthropic-messages", baseUrl: "https://p.invalid", keyGroup: "g", models: [{ id: "m", reasoning: true, contextWindow: 1000, maxTokens: 100, thinkingLevelMap }] }],
    });
    assert.deepEqual(parseCatalog(withMap({ off: null, max: "max" })).providers[0].models[0].thinkingLevelMap, { off: null, max: "max" });
    assert.throws(() => parseCatalog(withMap({ turbo: "turbo" })), /不是思考档位/);
    assert.throws(() => parseCatalog(withMap({ high: 3 })), /字符串或 null/);
    assert.throws(() => parseCatalog(withMap(["off"])), /必须是对象/);
  });
  test("下架的模型销售端看不到，默认模型不能下架，倍率要是合理数字", () => {
    const catalogOf = (models: unknown[], defaults?: unknown) => ({
      keyGroups: [{ id: "g", name: "G" }],
      providers: [
        { id: "p", api: "anthropic-messages", baseUrl: "https://p.invalid", keyGroup: "g", models },
        { id: "q", api: "anthropic-messages", baseUrl: "https://q.invalid", keyGroup: "g", models: [{ id: "x", contextWindow: 1000, maxTokens: 100, enabled: false }] },
      ],
      ...(defaults ? { defaults } : {}),
    });
    const parsed = parseCatalog(catalogOf([
      { id: "on", contextWindow: 1000, maxTokens: 100, rate: 0.2 },
      { id: "off", contextWindow: 1000, maxTokens: 100, enabled: false },
    ]));
    assert.equal(parsed.providers[0].models[0].rate, 0.2);
    assert.equal(parsed.providers[0].models[0].enabled, undefined);
    const live = liveCatalog(parsed);
    assert.deepEqual(live.providers.map((provider) => provider.id), ["p"]);
    assert.deepEqual(live.providers[0].models.map((model) => model.id), ["on"]);
    assert.deepEqual([...delistedModels(parsed)], ["p/off", "q/x"]);
    assert.throws(
      () => parseCatalog(catalogOf([{ id: "off", contextWindow: 1000, maxTokens: 100, enabled: false }], { provider: "p", model: "off" })),
      /默认模型已下架/,
    );
    assert.throws(() => parseCatalog(catalogOf([{ id: "m", contextWindow: 1000, maxTokens: 100, rate: -1 }])), /rate/);
    assert.throws(() => parseCatalog(catalogOf([{ id: "m", contextWindow: 1000, maxTokens: 100, rate: "0.2x" }])), /rate/);
    assert.throws(
      () => parseCatalog(catalogOf([{ id: "m", contextWindow: 1000, maxTokens: 100 }, { id: "m", contextWindow: 1000, maxTokens: 100 }])),
      /模型 ID 重复/,
    );
  });
  test("新会话指定的模型必须在目录里、并且填了 Key", async () => {
    const cases: [Record<string, unknown>, number, string][] = [
      [{ provider: "acme", modelId: "acme-1" }, 400, "no_api_key"],
      [{ provider: "faux", modelId: "nope" }, 400, "model_not_found"],
      [{ provider: "openai", modelId: "gpt-4o" }, 400, "model_not_found"],
      [{ provider: "faux" }, 400, "bad_request"],
    ];
    for (const [payload, status, error] of cases) {
      const response = await call({ method: "POST", url: "/api/agent/new", cookie: alice.cookie, payload });
      assert.equal(response.statusCode, status, JSON.stringify(payload));
      assert.equal(response.json().error, error);
    }
  });

  test("会话里不能切到目录外的模型", async () => {
    const id = await newSession(alice.cookie);
    const response = await call({ method: "POST", url: `/api/agent/${id}`, cookie: alice.cookie, payload: { type: "set_model", provider: "openai", modelId: "gpt-4o" } });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error, "model_not_found");
    await registry.close(alice.user.id, id);
  });
});

describe("对话", () => {
  let sessionId = "";
  let seen: { system: string; tools: string[]; user: string } | undefined;

  test("新会话用默认模型，第一条消息展开模板，系统提示词带日期", async () => {
    const created = await call({ method: "POST", url: "/api/agent/new", cookie: alice.cookie, payload: { cwd: "/etc", toolNames: ["bash"] } });
    assert.equal(created.statusCode, 200, created.body);
    const body = created.json();
    assert.deepEqual(body.model, { provider: "faux", modelId: "faux-1" });
    sessionId = body.sessionId;

    faux.setResponses([
      (context) => {
        seen = { system: systemTextOf(context.messages), tools: toolNamesOf(context.messages), user: lastUserTextOf(context.messages) };
        return fauxAssistantMessage("好的，先说说案情经过。");
      },
    ]);
    await prompt(alice.cookie, sessionId, "/lcr 张某夜间撬窗入户盗窃");
    assert.ok(seen);
    assert.match(seen.user, /lcr-legal-agent/);
    assert.match(seen.user, /案情：张某夜间撬窗入户盗窃/);
    assert.match(seen.system, /今天是 2026-10-17。/);
    assert.deepEqual(seen.tools, [...MAIN_TOOLS].sort());

    const text = (await call({ method: "POST", url: `/api/agent/${sessionId}`, cookie: alice.cookie, payload: { type: "get_last_assistant_text" } })).json();
    assert.equal(text.data.text ?? text.data, "好的，先说说案情经过。");
  });

  test("会话文件写在自己的目录里，列表和详情不暴露服务器路径", async () => {
    const files = fs.readdirSync(path.join(usersDir, alice.user.id, "sessions"), { recursive: true }) as string[];
    assert.ok(files.some((file) => file.endsWith(".jsonl")));

    const list = (await call({ method: "GET", url: "/api/sessions", cookie: alice.cookie })).json();
    assert.equal(list.sessions[0].id, sessionId);
    // 和 Pi 一样，记录里存的是展开后的模板。
    assert.match(list.sessions[0].firstMessage, /案情：张某夜间撬窗入户盗窃$/);
    assert.equal(list.sessions[0].path, "");

    for (const url of [`/api/sessions/${sessionId}`, `/api/sessions/${sessionId}/context?tail=10`, `/api/agent/${sessionId}`]) {
      const response = await call({ method: "GET", url, cookie: alice.cookie });
      assert.equal(response.statusCode, 200, url);
      assert.ok(!response.body.includes(tmp), `${url} 暴露了服务器路径`);
    }
    const state = (await call({ method: "GET", url: `/api/agent/${sessionId}`, cookie: alice.cookie })).json().state;
    assert.equal(state.systemPrompt, "");
    assert.equal(state.sessionFile, "");
  });

  test("改名对正在运行和已关闭的会话都生效", async () => {
    const renamed = await call({ method: "PATCH", url: `/api/sessions/${sessionId}`, cookie: alice.cookie, payload: { name: "某科技公司商机" } });
    assert.equal(renamed.statusCode, 200, renamed.body);
    await registry.close(alice.user.id, sessionId);
    await call({ method: "PATCH", url: `/api/sessions/${sessionId}`, cookie: alice.cookie, payload: { name: "某科技公司 二期" } });
    const list = (await call({ method: "GET", url: "/api/sessions", cookie: alice.cookie })).json();
    assert.equal(list.sessions[0].name, "某科技公司 二期");
  });

  test("拒绝 bash 等不支持的命令", async () => {
    for (const type of ["bash", "abort_bash", "fork", "export_html", "switch_session", "new_session"]) {
      const response = await call({ method: "POST", url: `/api/agent/${sessionId}`, cookie: alice.cookie, payload: { type, command: "id" } });
      assert.equal(response.statusCode, 400, type);
      assert.equal(response.json().error, "command_not_allowed");
    }
  });

  test("文件工具只能写 reports，不能覆盖；越界、bash、联网工具一律拒绝", async () => {
    fs.writeFileSync(path.join(workspaceOf(bob.user.id), "bob.md"), "bob 的笔记");
    const bobFile = path.join(workspaceOf(bob.user.id), "bob.md");
    const calls = [
      fauxToolCall("write", { path: "reports/某科技公司.md", content: "# 报告 v1" }, { id: "w1" }),
      fauxToolCall("write", { path: "notes.md", content: "x" }, { id: "w2" }),
      fauxToolCall("read", { path: bobFile }, { id: "r1" }),
      fauxToolCall("read", { path: "../../../../../../etc/hosts" }, { id: "r2" }),
      fauxToolCall("ls", { path: "~" }, { id: "l1" }),
      fauxToolCall("bash", { command: "id" }, { id: "b1" }),
      fauxToolCall("web_search", { query: "某科技公司 扩建" }, { id: "s1" }),
    ];
    let first = new Map<string, { isError: boolean; text: string }>();
    let second = new Map<string, { isError: boolean; text: string }>();
    faux.setResponses([
      toolCallsReply(calls),
      (context) => {
        first = toolResultsOf(context.messages);
        return toolCallsReply([
          fauxToolCall("write", { path: "reports/某科技公司.md", content: "# 覆盖" }, { id: "w3" }),
          fauxToolCall("edit", { path: "reports/某科技公司.md", edits: [{ oldText: "v1", newText: "v2" }] }, { id: "e1" }),
        ]);
      },
      (context) => {
        second = toolResultsOf(context.messages);
        return fauxAssistantMessage("报告已写好。");
      },
    ]);
    await prompt(alice.cookie, sessionId, "写一份报告");

    const report = path.join(workspaceOf(alice.user.id), "reports", "某科技公司.md");
    assert.equal(first.get("w1")?.isError, false, first.get("w1")?.text);
    assert.equal(first.get("w2")?.isError, true);
    assert.equal(fs.existsSync(path.join(workspaceOf(alice.user.id), "notes.md")), false);
    for (const id of ["r1", "r2", "l1", "b1", "s1"]) assert.equal(first.get(id)?.isError, true, `${id}: ${first.get(id)?.text}`);
    assert.ok(!first.get("r1")?.text.includes("bob 的笔记"));

    assert.equal(second.get("w3")?.isError, true);
    assert.match(second.get("w3")?.text ?? "", /文件已存在/);
    assert.equal(second.get("e1")?.isError, false, second.get("e1")?.text);
    assert.equal(fs.readFileSync(report, "utf8"), "# 报告 v2");
    assert.equal(fs.statSync(report).mode & 0o777, 0o600);
  });
});

describe("类案检索对话", () => {
  const good = {
    summary: "案例 d1 与我的案情在作案方式和金额上最相近。",
    comparisons: [
      {
        doc_id: "d1",
        similarity: "高",
        judgement: { claim: "该案记载判处有期徒刑一年", case_quote: "判处有期徒刑一年" },
        similar: [{ claim: "两案都是夜间撬窗入户盗窃现金，金额都是3000元", case_quote: "盗走现金3000元", query_quote: "盗走现金3000元及手机一部" }],
        different: [{ claim: "案例里被告人如实供述，我的案情只写了主动投案", case_quote: "案发后李某主动投案并如实供述", query_quote: "案发后张某主动投案" }],
        reference: "可对照夜间撬窗入户和盗窃金额",
        caveat: "案例没有提到手机。",
      },
    ],
  };
  const bad = { ...good, comparisons: [{ ...good.comparisons[0], similar: [{ claim: "金额相同", case_quote: "盗走现金5000元" }], different: [] }] };

  test("检索、读原文、核验、报告、反馈走通；伪造引文和越界案例被拒", async () => {
    const id = await newSession(alice.cookie);
    let results = new Map<string, { isError: boolean; text: string }>();
    const grab = (context: { messages: Message[] }) => (results = toolResultsOf(context.messages));
    const stages: Map<string, { isError: boolean; text: string }>[] = [];
    faux.setResponses([
      toolCallsReply([fauxToolCall("erf_search_cases", { text: QUERY_TEXT, top_k: 2 }, { id: "s1" })]),
      (context) => {
        stages.push(grab(context));
        return toolCallsReply([
          fauxToolCall("erf_read_case", { doc_id: "d1" }, { id: "e1" }),
          fauxToolCall("erf_read_case", { doc_id: "d9" }, { id: "e2" }),
        ]);
      },
      (context) => {
        stages.push(grab(context));
        return toolCallsReply([fauxToolCall("erf_submit_comparison", bad, { id: "c1" })]);
      },
      (context) => {
        stages.push(grab(context));
        return toolCallsReply([fauxToolCall("erf_submit_comparison", good, { id: "c2" })]);
      },
      (context) => {
        stages.push(grab(context));
        return toolCallsReply([
          fauxToolCall("erf_make_report", { title: "测试报告" }, { id: "m1" }),
          fauxToolCall("erf_record_feedback", { doc_id: "d1", kind: "useful", note: "这个案例有用" }, { id: "f1" }),
        ]);
      },
      (context) => {
        stages.push(grab(context));
        return fauxAssistantMessage("已完成。");
      },
    ]);
    await prompt(alice.cookie, id, "找类案");

    const search = stages[0]!.get("s1")!;
    assert.equal(search.isError, false, search.text);
    assert.match(search.text, /\[《李某盗窃案》\]\(#case-d1\) 高度相关/);
    assert.match(search.text, /裁判结果：判处有期徒刑一年/);
    // 模型看到的检索结果里没有分数、覆盖、引擎、评测标签、评测案情编号，也没有内部评分字段
    assert.doesNotMatch(search.text, /得分|分数|覆盖|已读|引擎|词面|权重|label|bench-query|0\.\d|\[句/);
    const read = stages[1]!.get("e1")!;
    assert.equal(read.isError, false, read.text);
    assert.match(read.text, /\[j1\] 判处有期徒刑一年/);
    assert.match(read.text, /\[f1\] 被告人李某于2022年8月夜间撬开某住户的窗户进入室内，盗走现金3000元。/);
    assert.doesNotMatch(read.text, /强度|注意力|覆盖|已读|引擎|词面|0\.\d|相似（/);
    assert.equal(stages[1]!.get("e2")!.isError, true, "没检索到的案例不能读");
    assert.equal(erf.evidenceCalls, 0, "产品主流程不再调用 evidence");
    assert.match(stages[2]!.get("c1")!.text, /核验未通过/);
    assert.match(stages[2]!.get("c1")!.text, /逐字找不到/);
    assert.match(stages[3]!.get("c2")!.text, /核验通过/);
    // 核验通过后返回排好版的回答：结论在前，案例名是可点开的链接，四个固定小节齐全。
    const answer = stages[3]!.get("c2")!.text;
    assert.match(answer, /\*\*结论\*\*：案例 d1/);
    assert.match(answer, /\[《李某盗窃案》\]\(#case-d1\)/);
    for (const part of ["**裁判结果**", "**关键相同点**", "**关键差异**", "**可参考之处**"]) assert.ok(answer.includes(part), part);
    assert.equal(stages[4]!.get("m1")!.isError, false, stages[4]!.get("m1")!.text);
    assert.equal(stages[4]!.get("f1")!.isError, false);
    assert.equal(erf.retrieves.at(-1)?.query_text, QUERY_TEXT);
    assert.equal(erf.feedbacks.length, 1);
    const feedback = erf.feedbacks[0] as { kind: string; query_ref: string; doc_id: string; note: string };
    // 对话里自己检索的结果也存进了检索历史，反馈指向那条记录；对话里的案例名据此可以点开。
    assert.match(feedback.query_ref, /^h:ls/);
    const linked = await call({ method: "GET", url: `/api/legal/sessions/${id}/cases`, cookie: alice.cookie });
    assert.equal(linked.statusCode, 200, linked.body);
    assert.deepEqual(linked.json().cases.map((c: { doc_id: string }) => c.doc_id), ["d1", "d2"]);
    const others = await call({ method: "GET", url: `/api/legal/sessions/${id}/cases`, cookie: bob.cookie });
    assert.deepEqual(others.json(), { history_id: null, cases: [] });
    assert.deepEqual({ ...feedback, query_ref: "" }, { kind: "useful", query_ref: "", doc_id: "d1", note: "这个案例有用" });

    const reportsDir = path.join(workspaceOf(alice.user.id), "reports");
    const name = fs.readdirSync(reportsDir).find((file) => file.startsWith("类案检索报告-"))!;
    const html = fs.readFileSync(path.join(reportsDir, name), "utf8");
    assert.match(html, /案发后李某主动投案并如实供述/);
    assert.match(html, /检索高度相关/);
    assert.match(html, /1\. 检索结论[\s\S]*2\. 案例总览[\s\S]*3\. 逐案对比/);
    assert.match(html, /可参考之处/);
    assert.match(html, /该案记载判处有期徒刑一年/);
    assert.doesNotMatch(html, /词面演示打分器|检索分|已读|检索引擎|案例编号|不构成法律意见/);
    await registry.close(alice.user.id, id);
  });

  test("对话关联检索：legal_context 校验归属、绑定、重启后恢复；题面里不用贴案情", async () => {
    const search = (await call({ method: "POST", url: "/api/legal/retrieve", cookie: alice.cookie, payload: { text: QUERY_TEXT } })).json();
    const context = { history_id: search.id, doc_id: "d1" };
    const created = await call({ method: "POST", url: "/api/agent/new", cookie: alice.cookie, payload: { type: "ensure_session", legal_context: context } });
    assert.equal(created.statusCode, 200, created.body);
    const id = created.json().sessionId as string;

    // 别人的检索和不存在的案例都当作找不到，消息不会发出去
    const stolen = await call({ method: "POST", url: `/api/agent/${await newSession(bob.cookie)}`, cookie: bob.cookie, payload: { type: "prompt", message: "hi", legal_context: context } });
    assert.equal(stolen.statusCode, 404);
    assert.equal(stolen.json().error, "legal_history_not_found");
    assert.equal(stolen.json().accepted, false);
    const wrongDoc = await call({ method: "POST", url: `/api/agent/${id}`, cookie: alice.cookie, payload: { type: "prompt", message: "hi", legal_context: { history_id: search.id, doc_id: "d9" } } });
    assert.equal(wrongDoc.statusCode, 404);
    assert.equal(wrongDoc.json().error, "legal_case_not_found");
    assert.equal((await call({ method: "POST", url: `/api/agent/${id}`, cookie: alice.cookie, payload: { type: "get_state", legal_context: { history_id: "bad id!" } } })).statusCode, 400);

    const askAndRead = async (message: string) => {
      let text = "";
      faux.setResponses([
        toolCallsReply([fauxToolCall("erf_read_context", {}, { id: "x1" })]),
        (ctx) => {
          text = toolResultsOf(ctx.messages).get("x1")!.text;
          return fauxAssistantMessage("好。");
        },
      ]);
      await prompt(alice.cookie, id, message);
      return text;
    };
    const first = await askAndRead("这个案例和我的案情有哪些关键异同？");
    assert.ok(first.includes(QUERY_TEXT), first);
    assert.match(first, /用户当前关注：第 1 个案例 d1《李某盗窃案》/);
    assert.match(first, /2\. \[《王某诈骗案》\]\(#case-d2\)/);
    assert.doesNotMatch(first, /得分|引擎|bench-query/);

    await registry.close(alice.user.id, id);
    assert.equal(registry.live(alice.user.id, id), null);
    const again = await askAndRead("再说说它的裁判结果");
    assert.ok(again.includes(QUERY_TEXT), "重新打开会话后绑定还在");
    assert.match(again, /用户当前关注：第 1 个案例 d1/);

    const row = db.prepare("SELECT history_id, doc_id FROM legal_session_context WHERE session_id = ?").get(id) as { history_id: string; doc_id: string };
    assert.deepEqual({ ...row }, { history_id: search.id, doc_id: "d1" });
    await registry.close(alice.user.id, id);
    await call({ method: "DELETE", url: `/api/sessions/${id}`, cookie: alice.cookie });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM legal_session_context WHERE session_id = ?").get(id)!.n, 0);
  });

  test("换一次检索就是新的绑定：旧案例不能再读", async () => {
    const first = (await call({ method: "POST", url: "/api/legal/retrieve", cookie: alice.cookie, payload: { text: QUERY_TEXT } })).json();
    const second = (await call({ method: "POST", url: "/api/legal/retrieve", cookie: alice.cookie, payload: { text: "另一个案情：王某借贷款名义骗取钱财。" } })).json();
    const id = await newSession(alice.cookie);
    let blocked = { isError: false, text: "" };
    faux.setResponses([toolCallsReply([fauxToolCall("erf_read_context", {}, { id: "x1" })]), fauxAssistantMessage("好。")]);
    await call({ method: "POST", url: `/api/agent/${id}`, cookie: alice.cookie, payload: { type: "prompt", message: "q1", legal_context: { history_id: first.id } } });
    await waitIdle(alice.cookie, id);
    faux.setResponses([
      toolCallsReply([fauxToolCall("erf_read_context", {}, { id: "x2" })]),
      (ctx) => {
        blocked = toolResultsOf(ctx.messages).get("x2")!;
        return fauxAssistantMessage("好。");
      },
    ]);
    const rebound = await call({ method: "POST", url: `/api/agent/${id}`, cookie: alice.cookie, payload: { type: "prompt", message: "q2", legal_context: { history_id: second.id } } });
    assert.equal(rebound.statusCode, 200, rebound.body);
    await waitIdle(alice.cookie, id);
    assert.ok(blocked.text.includes("另一个案情：王某借贷款名义骗取钱财。"), blocked.text);
    assert.ok(!blocked.text.includes("撬开邻居家的门窗"));
    await registry.close(alice.user.id, id);
  });

  test("没有通过核验时不能生成报告", async () => {
    const id = await newSession(alice.cookie);
    let text = "";
    let isError = false;
    faux.setResponses([
      toolCallsReply([fauxToolCall("erf_make_report", {}, { id: "m1" })]),
      (context) => {
        const result = toolResultsOf(context.messages).get("m1")!;
        ({ text, isError } = result);
        return fauxAssistantMessage("好。");
      },
    ]);
    await prompt(alice.cookie, id, "出报告");
    assert.equal(isError, true);
    assert.match(text, /还没有通过核验/);
    await registry.close(alice.user.id, id);
  });

  test("/api/legal 需要登录，检索只返回等级，旧的透传接口没有了", async () => {
    assert.equal((await call({ method: "GET", url: "/api/legal/history" })).statusCode, 401);
    const found = await call({ method: "POST", url: "/api/legal/retrieve", cookie: alice.cookie, payload: { text: QUERY_TEXT } });
    assert.equal(found.statusCode, 200, found.body);
    assert.deepEqual(found.json().hits.map((hit: { doc_id: string }) => hit.doc_id), Object.keys(DOCS));
    assert.doesNotMatch(found.body, /score|engine|label|bench-query/);
    assert.equal((await call({ method: "POST", url: "/api/legal/retrieve", cookie: alice.cookie, payload: { text: "x" } })).statusCode, 400);
    assert.equal((await call({ method: "POST", url: "/api/legal/search", cookie: alice.cookie, payload: { mode: "free", query_text: QUERY_TEXT } })).statusCode, 404);
  });
});

describe("用户之间隔离", () => {
  test("别人的会话一律当作不存在", async () => {
    const id = (await call({ method: "GET", url: "/api/sessions", cookie: alice.cookie })).json().sessions[0].id as string;
    assert.deepEqual((await call({ method: "GET", url: "/api/sessions", cookie: bob.cookie })).json().sessions, []);

    const requests: InjectOptions[] = [
      { method: "GET", url: `/api/sessions/${id}` },
      { method: "GET", url: `/api/sessions/${id}/context` },
      { method: "GET", url: `/api/sessions/${id}/state` },
      { method: "GET", url: `/api/agent/${id}/events` },
      { method: "PATCH", url: `/api/sessions/${id}`, payload: { name: "抢走" } },
      { method: "DELETE", url: `/api/sessions/${id}` },
      { method: "POST", url: `/api/agent/${id}`, payload: { type: "get_state" } },
    ];
    for (const request of requests) {
      const response = await call({ ...request, cookie: bob.cookie });
      assert.equal(response.statusCode, 404, `${request.method} ${request.url}`);
      assert.equal(response.json().error, "session_not_found");
    }
    const sent = await call({ method: "POST", url: `/api/agent/${id}`, cookie: bob.cookie, payload: { type: "prompt", message: "hi" } });
    assert.equal(sent.statusCode, 404);
    assert.equal(sent.json().accepted, false);

    const state = (await call({ method: "GET", url: `/api/agent/${id}`, cookie: bob.cookie })).json();
    assert.deepEqual(state, { running: false });

    const deleted = (await call({ method: "POST", url: "/api/sessions/delete", cookie: bob.cookie, payload: { ids: [id] } })).json();
    assert.deepEqual(deleted, { deleted: [], missing: [id], running: [] });
    assert.equal((await call({ method: "GET", url: `/api/sessions/${id}`, cookie: alice.cookie })).statusCode, 200);
  });

  test("奇怪的会话 id 当作不存在", async () => {
    for (const id of ["..", "..%2F..%2Fetc", "abc", "a".repeat(81)]) {
      const response = await call({ method: "POST", url: `/api/agent/${id}`, cookie: alice.cookie, payload: { type: "get_state" } });
      assert.ok([400, 404].includes(response.statusCode), `${id}: ${response.statusCode}`);
    }
  });

  test("删除自己的会话", async () => {
    const id = await newSession(bob.cookie);
    faux.setResponses([fauxAssistantMessage("你好")]);
    await prompt(bob.cookie, id, "你好");
    const deleted = (await call({ method: "POST", url: "/api/sessions/delete", cookie: bob.cookie, payload: { ids: [id, id] } })).json();
    assert.deepEqual(deleted, { deleted: [id], missing: [], running: [] });
    assert.deepEqual((await call({ method: "GET", url: "/api/sessions", cookie: bob.cookie })).json().sessions, []);
    assert.equal(registry.live(bob.user.id, id), null);
  });

  test("会话状态：在跑带上状态，关掉的只确认存在；单个删除", async () => {
    const id = await newSession(bob.cookie);
    faux.setResponses([fauxAssistantMessage("你好")]);
    await prompt(bob.cookie, id, "你好");

    const running = (await call({ method: "GET", url: `/api/sessions/${id}/state`, cookie: bob.cookie })).json();
    assert.equal(running.running, true);
    assert.equal(running.state.isStreaming, false);
    await registry.close(bob.user.id, id);
    assert.deepEqual((await call({ method: "GET", url: `/api/sessions/${id}/state`, cookie: bob.cookie })).json(), { running: false });

    const deleted = await call({ method: "DELETE", url: `/api/sessions/${id}`, cookie: bob.cookie });
    assert.equal(deleted.statusCode, 200, deleted.body);
    assert.deepEqual(deleted.json(), { success: true });
    assert.equal((await call({ method: "GET", url: `/api/sessions/${id}/state`, cookie: bob.cookie })).statusCode, 404);
    assert.equal((await call({ method: "DELETE", url: `/api/sessions/${id}`, cookie: bob.cookie })).statusCode, 404);
  });
});

describe("我的报告", () => {
  const reportsOf = (userId: string) => path.join(workspaceOf(userId), "reports");

  test("只列自己 reports 下的文档，跳过符号链接和其他文件", async () => {
    const reports = reportsOf(alice.user.id);
    fs.mkdirSync(path.join(reports, "2026"), { recursive: true });
    fs.writeFileSync(path.join(reports, "2026", "某制造企业.md"), "# 某制造企业\n\n下一步：约试点", { mode: 0o600 });
    fs.writeFileSync(path.join(reports, "备注.bin"), "x");
    const outside = path.join(tmp, "outside-report.md");
    fs.writeFileSync(outside, "不该被读到");
    fs.symlinkSync(outside, path.join(reports, "外链.md"));

    const list = (await call({ method: "GET", url: "/api/me/reports", cookie: alice.cookie })).json();
    const paths = list.reports.map((report: { path: string }) => report.path);
    assert.ok(paths.includes("2026/某制造企业.md"), paths.join(","));
    assert.ok(!paths.includes("外链.md") && !paths.includes("备注.bin"), paths.join(","));
    assert.ok(!JSON.stringify(list).includes(tmp));

    const url = `/api/me/reports/content?path=${encodeURIComponent("2026/某制造企业.md")}`;
    const read = await call({ method: "GET", url, cookie: alice.cookie });
    assert.equal(read.statusCode, 200, read.body);
    assert.match(read.json().content, /下一步：约试点/);
    assert.equal(read.json().name, "某制造企业.md");
  });

  test("越界、符号链接和别人的报告都读不到", async () => {
    for (const bad of ["外链.md", "../../agent/auth.json", "/etc/hosts", "2026//某制造企业.md", "备注.bin", ""]) {
      const response = await call({ method: "GET", url: `/api/me/reports/content?path=${encodeURIComponent(bad)}`, cookie: alice.cookie });
      assert.equal(response.statusCode, 404, `${bad}: ${response.body}`);
    }
    const url = `/api/me/reports/content?path=${encodeURIComponent("2026/某制造企业.md")}`;
    assert.equal((await call({ method: "GET", url, cookie: bob.cookie })).statusCode, 404);
    assert.ok(!(await call({ method: "GET", url: "/api/me/reports", cookie: bob.cookie })).body.includes("某制造企业"));
    assert.equal((await call({ method: "GET", url: "/api/me/reports" })).statusCode, 401);
  });

  test("html 报告被列出且 kind 正确，内容原样返回；符号链接和超限被拒", async () => {
    const reports = reportsOf(alice.user.id);
    const html = "<!doctype html><html><head><title>x</title></head><body>可视化</body></html>";
    fs.writeFileSync(path.join(reports, "可视化.html"), html, { mode: 0o600 });
    fs.writeFileSync(path.join(reports, "演示.HTM"), "<html><body>大写</body></html>", { mode: 0o600 });
    fs.writeFileSync(path.join(reports, "备查.txt"), "text", { mode: 0o600 });
    const outsideHtml = path.join(tmp, "outside-html.html");
    fs.writeFileSync(outsideHtml, "不该被读到");
    fs.symlinkSync(outsideHtml, path.join(reports, "外链.html"));

    const list = (await call({ method: "GET", url: "/api/me/reports", cookie: alice.cookie })).json();
    const kinds = Object.fromEntries(list.reports.map((r: { path: string; kind: string }) => [r.path, r.kind]));
    assert.equal(kinds["可视化.html"], "html", JSON.stringify(kinds));
    assert.equal(kinds["演示.HTM"], "html");
    assert.equal(kinds["备查.txt"], "text");
    assert.equal(kinds["2026/某制造企业.md"], "markdown");
    assert.ok(!("外链.html" in kinds), JSON.stringify(kinds));

    const read = (await call({
      method: "GET",
      url: `/api/me/reports/content?path=${encodeURIComponent("可视化.html")}`,
      cookie: alice.cookie,
    }));
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().kind, "html");
    assert.equal(read.json().content, html);

    const symlink = (await call({
      method: "GET",
      url: `/api/me/reports/content?path=${encodeURIComponent("外链.html")}`,
      cookie: alice.cookie,
    }));
    assert.equal(symlink.statusCode, 404, symlink.body);

    fs.writeFileSync(path.join(reports, "超限.html"), Buffer.alloc(2 * 1024 * 1024 + 1), { mode: 0o600 });
    const tooLarge = (await call({
      method: "GET",
      url: `/api/me/reports/content?path=${encodeURIComponent("超限.html")}`,
      cookie: alice.cookie,
    }));
    assert.equal(tooLarge.statusCode, 400, tooLarge.body);
    assert.equal(tooLarge.json().error, "report_too_large");
  });
});

describe("事件流", () => {
  test("先发 connected，再推这一轮的事件和 prompt_done", async () => {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const id = await newSession(alice.cookie);
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/agent/${id}/events`, {
      headers: { cookie: `${SESSION_COOKIE}=${alice.cookie}` },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);

    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const types: string[] = [];
    let buffer = "";
    const readUntil = async (type: string) => {
      while (!types.includes(type)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`事件流提前结束，收到：${types.join(",")}`);
        buffer += value;
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          const data = block.split("\n").find((line) => line.startsWith("data: "));
          if (data) types.push(JSON.parse(data.slice(6)).type);
        }
      }
    };
    await readUntil("connected");

    faux.setResponses([fauxAssistantMessage("收到")]);
    const sent = await call({ method: "POST", url: `/api/agent/${id}`, cookie: alice.cookie, payload: { type: "prompt", message: "你好" } });
    assert.equal(sent.statusCode, 200, sent.body);
    await readUntil("prompt_done");
    assert.equal(types[0], "connected");
    assert.ok(types.includes("message_end"), types.join(","));
    controller.abort();
    await registry.close(alice.user.id, id);
  });
});

describe("看门狗", () => {
  type Reply = ReturnType<typeof fauxAssistantMessage>;

  /** 用短阈值另开一个登记处跑一轮，收集这一轮的全部事件。 */
  async function runWatched(limits: { stallMs?: number; maxRunMs?: number }, message: string) {
    const watched = new AgentRegistry({ config, catalog, erf, testKey, createRuntime, now: () => NOW, ...limits });
    try {
      const session = await watched.create(alice.user.id);
      const events: AgentEventLike[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = new Promise<void>((resolve, reject) => {
        session.onEvent((event) => {
          events.push(event);
          if (event.type === "prompt_done") resolve();
        });
        timer = setTimeout(() => reject(new Error(`这一轮一直没有结束，收到：${events.map((event) => event.type).join(",")}`)), 5_000);
      });
      await session.send({ type: "prompt", message });
      await done.finally(() => clearTimeout(timer));
      return { events, running: session.isRunning() };
    } finally {
      await watched.disposeAll();
    }
  }

  /** 一直不返回、直到被中止的模型调用。 */
  function hang(onAbort?: () => void) {
    return (_context: unknown, options?: { signal?: AbortSignal }) =>
      new Promise<Reply>((resolve) => {
        options?.signal?.addEventListener("abort", () => {
          onAbort?.();
          resolve(fauxAssistantMessage("太晚了"));
        }, { once: true });
      });
  }

  const errorsOf = (events: AgentEventLike[]) => events.filter((event) => event.type === "prompt_error");
  const doneOf = (events: AgentEventLike[]) => events.find((event) => event.type === "prompt_done");

  test("模型一直没有输出时自动停止这一轮", async () => {
    let aborted = false;
    faux.setResponses([hang(() => (aborted = true))]);
    const { events, running } = await runWatched({ stallMs: 200 }, "你好");
    const errors = errorsOf(events);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0].errorMessage), /没有任何输出，已自动停止/);
    assert.equal(doneOf(events)?.aborted, true);
    assert.ok(aborted);
    assert.equal(running, false);
  });

  test("一轮总时长超过上限也停止", async () => {
    faux.setResponses([hang()]);
    const { events } = await runWatched({ maxRunMs: 200 }, "你好");
    assert.match(String(errorsOf(events)[0]?.errorMessage), /已经运行了/);
    assert.equal(doneOf(events)?.aborted, true);
  });
});
