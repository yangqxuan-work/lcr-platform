import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  isGloballyAvailable,
  isPluginActive,
  loadEnabledPluginExtensions,
  manifestEntryById,
  pluginId,
  pluginsDirOf,
  readPluginManifest,
  setSystemPluginAvailable,
} from "../src/agent/plugins.ts";

// 插件清单来自 Pi 原生包目录（settings.json + npm/node_modules）。全部用临时目录和最小 fixture，
// 不安装、不执行任何第三方包代码，也不碰真实 data/。

let tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-plugins-test-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

function installFixture(systemDir: string, name: string, pi?: Record<string, unknown>): string {
  const root = path.join(systemDir, "pi", "npm", "node_modules", name);
  fs.mkdirSync(path.join(root, "ext"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name, version: "1.2.3", ...(pi ? { pi } : {}) }));
  fs.writeFileSync(path.join(root, "ext", "index.js"), "export default () => {};");
  return root;
}

function declare(systemDir: string, names: string[]): void {
  fs.mkdirSync(path.join(systemDir, "pi"), { recursive: true });
  fs.writeFileSync(path.join(systemDir, "pi", "settings.json"), JSON.stringify({ packages: names.map((name) => `npm:${name}`) }));
}

test("清单：已安装、未安装、待配置各有实际状态", () => {
  const dir = tempDir();
  installFixture(dir, "billion-context");
  installFixture(dir, "pi-subagents");
  installFixture(dir, "some-unknown-pkg");
  declare(dir, ["billion-context", "pi-subagents", "some-unknown-pkg"]);
  const byId = new Map(readPluginManifest(dir).map((entry) => [entry.id, entry]));
  assert.equal(byId.get("billion-context")?.installed, true);
  assert.equal(byId.get("billion-context")?.version, "1.2.3");
  assert.equal(byId.get("billion-context")?.reason, undefined);
  assert.equal(byId.get("openwiki")?.installed, false);
  assert.equal(byId.get("openwiki")?.reason, "未安装");
  assert.equal(byId.get("pi-subagents")?.installed, true);
  assert.ok(byId.get("pi-subagents")?.reason);
  assert.ok(byId.get("some-unknown-pkg")?.reason);
  assert.equal(pluginId("@juicesharp/rpiv-todo"), "juicesharp-rpiv-todo");
  assert.equal(manifestEntryById(dir, "missing"), undefined);
});

test("全局可用性：必须已安装、无待配置原因，且没被下架", () => {
  const dir = tempDir();
  installFixture(dir, "billion-context");
  installFixture(dir, "pi-subagents");
  declare(dir, ["billion-context", "pi-subagents"]);
  const available = manifestEntryById(dir, "billion-context")!;
  assert.equal(isGloballyAvailable(dir, available), true);
  setSystemPluginAvailable(dir, "billion-context", false);
  assert.equal(isGloballyAvailable(dir, available), false);
  setSystemPluginAvailable(dir, "billion-context", true);
  assert.equal(isGloballyAvailable(dir, available), true);
  assert.equal(isGloballyAvailable(dir, manifestEntryById(dir, "pi-subagents")!), false);
  assert.equal(isGloballyAvailable(dir, manifestEntryById(dir, "openwiki")!), false);
  assert.equal(pluginsDirOf(dir), path.join(dir, "plugins"));
});

test("生效：只看管理员的全局可用和默认开启，用户目录里的 plugins.json 无效", async () => {
  const root = tempDir();
  const ctx = installFixture(root, "billion-context", { extensions: ["./ext/index.js"] });
  declare(root, ["billion-context"]);
  const entry = manifestEntryById(root, "billion-context")!;
  assert.equal(isPluginActive(root, entry), true);
  const agentDir = path.join(root, "users", "u_aaaaaaaaaaaa", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "plugins.json"), JSON.stringify({ enabled: { "billion-context": false } }));
  const loaded = await loadEnabledPluginExtensions(root);
  const realCtx = fs.realpathSync(ctx);
  assert.ok(loaded.extensionPaths!.some((file) => fs.realpathSync(file).startsWith(realCtx + path.sep)));
  setSystemPluginAvailable(root, "billion-context", false);
  assert.equal(isPluginActive(root, entry), false);
});

test("加载：只解析全局可用且默认开启的包，资源限定在包目录内", async () => {
  const root = tempDir();
  const web = installFixture(root, "pi-web-access", { extensions: ["./ext/index.js"] });
  const ctx = installFixture(root, "billion-context", { extensions: ["./ext/index.js"] });
  installFixture(root, "pi-subagents", { extensions: ["./ext/index.js"] });
  declare(root, ["pi-web-access", "billion-context", "pi-subagents"]);

  // 类案对比只能引用检索工具取到的案例原文，联网搜索不默认开启。
  let loaded = await loadEnabledPluginExtensions(root);
  assert.equal(loaded.webEnabled, false);
  assert.deepEqual(loaded.webExtensionPaths, []);
  const realWeb = fs.realpathSync(web);
  const realCtx = fs.realpathSync(ctx);
  const inside = (file: string, base: string) => fs.realpathSync(file).startsWith(base + path.sep);
  assert.ok(loaded.extensionPaths!.some((file) => inside(file, realCtx)));
  assert.ok(loaded.extensionPaths!.every((file) => !inside(file, realWeb)));
  assert.ok(loaded.extensionPaths!.every((file) => !fs.realpathSync(file).includes("pi-subagents")));

  setSystemPluginAvailable(root, "billion-context", false);
  loaded = await loadEnabledPluginExtensions(root);
  assert.deepEqual(loaded.extensionPaths, []);
});
