import fs from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../config.ts";
import { piDirOf, stripSecretEnv } from "../agent/bootstrap.ts";

const USAGE = `用法：npm run plugins -- <命令>

  install npm:<包名>     使用 Pi 官方包管理器安装（可指定 @版本）
  install-requested     安装本项目选定的九个官方包
  list                  查看实际安装版本及配置状态

插件保存在项目专用 Pi 目录，不需要 lcr-plugin.json。`;

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ options: { help: { type: "boolean", short: "h" } }, allowPositionals: true });
  if (values.help || !positionals[0]) { console.log(USAGE); return; }
  const config = loadConfig();
  stripSecretEnv();
  process.env.PI_CODING_AGENT_DIR = piDirOf(config.systemDir);
  process.env.PI_TELEMETRY = "0";
  process.env.PI_SKIP_VERSION_CHECK = "1";
  const { readPluginManifest, REQUESTED_PACKAGES } = await import("../agent/plugins.ts");
  if (positionals[0] === "list") {
    for (const entry of readPluginManifest(config.systemDir)) {
      console.log(`${entry.source}\t${entry.version || "未安装"}\t${entry.reason || "可用"}`);
    }
    return;
  }
  const sources = positionals[0] === "install-requested" ? REQUESTED_PACKAGES.map((name) => `npm:${name}`)
    : positionals[0] === "install" && positionals[1] ? [positionals[1]] : [];
  if (sources.length === 0 || sources.some((source) => !/^npm:(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:@[^\s]+)?$/i.test(source))) {
    throw new Error(USAGE);
  }
  fs.mkdirSync(piDirOf(config.systemDir), { recursive: true, mode: 0o700 });
  const { DefaultPackageManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const manager = new DefaultPackageManager({
    cwd: piDirOf(config.systemDir), agentDir: piDirOf(config.systemDir),
    settingsManager: SettingsManager.create(piDirOf(config.systemDir), piDirOf(config.systemDir)),
  });
  for (const source of sources) {
    await manager.installAndPersist(source);
    console.log(`已安装 ${source}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "插件操作失败");
  process.exitCode = 1;
});
