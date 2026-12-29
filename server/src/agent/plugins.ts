import fs from "node:fs";
import path from "node:path";
import { DefaultPackageManager, SettingsManager, type InlineExtension, type PackageSource } from "@earendil-works/pi-coding-agent";
import { piDirOf } from "./bootstrap.ts";
import { REPO_ROOT } from "../config.ts";

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const REQUESTED_PACKAGES = [
  "pi-mcp-adapter", "billion-context", "pi-web-access", "pi-subagents", "pi-mcp-extension",
  "@langfuse/pi-observability-plugin", "@juicesharp/rpiv-ask-user-question", "@juicesharp/rpiv-todo", "openwiki",
] as const;

const PACKAGE_INFO: Record<string, { name: string; description: string; defaultEnabled: boolean; setup?: string }> = {
  "pi-web-access": { name: "Web Search", description: "网页搜索与内容读取", defaultEnabled: false, setup: "类案对比只能引用检索工具取到的案例原文，联网搜索默认关闭" },
  "billion-context": { name: "Billion Context", description: "上下文管理", defaultEnabled: true },
  "@juicesharp/rpiv-ask-user-question": { name: "Ask User Question", description: "交互式提问", defaultEnabled: true },
  "@juicesharp/rpiv-todo": { name: "Todo", description: "任务清单", defaultEnabled: true },
  "pi-subagents": { name: "Pi Subagents", description: "子代理协作", defaultEnabled: false, setup: "子代理自带不受限的命令与文件工具，需先做隔离才能开放" },
  "pi-mcp-adapter": { name: "MCP Adapter", description: "MCP 工具接入", defaultEnabled: false, setup: "待配置 MCP 服务与工具权限" },
  "pi-mcp-extension": { name: "MCP Extension", description: "MCP 扩展", defaultEnabled: false, setup: "待配置 MCP 服务与工具权限" },
  "@langfuse/pi-observability-plugin": { name: "Langfuse", description: "运行观测", defaultEnabled: false, setup: "待配置观测服务及数据范围" },
  "openwiki": { name: "OpenWiki", description: "Wiki 知识管理", defaultEnabled: true },
};

export interface PluginManifestEntry {
  id: string;
  name: string;
  description: string;
  source: string;
  version: string;
  defaultEnabled: boolean;
  installed: boolean;
  reason?: string;
  /** 仅供宿主解析，不进入 HTTP 响应。 */
  packageRoot?: string;
  packageSource?: PackageSource;
}

export function pluginsDirOf(systemDir: string): string { return path.join(systemDir, "plugins"); }
export function pluginId(name: string): string { return name.replace(/^@/, "").replace(/\//g, "-"); }

export function readJsonFile(file: string): unknown | undefined {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return undefined; }
}

export function writeJsonAtomic(file: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
}

function packageName(source: string): string | undefined {
  const match = /^npm:((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)(?:@[^\s]+)?$/i.exec(source);
  return match?.[1];
}

function configuredPackages(systemDir: string): PackageSource[] {
  const settings = readJsonFile(path.join(piDirOf(systemDir), "settings.json")) as { packages?: PackageSource[] } | undefined;
  return Array.isArray(settings?.packages) ? settings.packages.filter((entry) => {
    const source = typeof entry === "string" ? entry : entry?.source;
    return typeof source === "string" && Boolean(packageName(source));
  }) : [];
}

/** 清单来自 Pi 原生 settings 与包自身 package.json，无需 LCR 描述文件。 */
export function readPluginManifest(systemDir: string): PluginManifestEntry[] {
  const configured = configuredPackages(systemDir);
  const byName = new Map(configured.map((entry) => [packageName(typeof entry === "string" ? entry : entry.source)!, entry]));
  const names = [...new Set([...REQUESTED_PACKAGES, ...byName.keys()])];
  return names.map((name) => {
    const info = PACKAGE_INFO[name];
    const managedRoot = path.join(piDirOf(systemDir), "npm", "node_modules", name);
    // 已有内置联网包继续可用；安装到 Pi 包目录后只使用该版本，避免重复注册。
    const root = fs.existsSync(path.join(managedRoot, "package.json")) ? managedRoot
      : name === "pi-web-access" ? path.join(REPO_ROOT, "node_modules", name) : undefined;
    const meta = root ? readJsonFile(path.join(root, "package.json")) as { name?: string; version?: string } | undefined : undefined;
    const installed = meta?.name === name && typeof meta.version === "string";
    return {
      id: pluginId(name), name: info?.name ?? name, description: info?.description ?? name,
      source: typeof byName.get(name) === "string" ? byName.get(name) as string : `npm:${name}`,
      version: installed ? meta!.version! : "", defaultEnabled: info?.defaultEnabled ?? false, installed,
      ...(!installed ? { reason: "未安装" } : info?.setup ? { reason: info.setup } : !info ? { reason: "待配置工具权限" } : {}),
      ...(installed ? { packageRoot: root, packageSource: byName.get(name) } : {}),
    };
  });
}

export function manifestEntryById(systemDir: string, id: string): PluginManifestEntry | undefined {
  return readPluginManifest(systemDir).find((entry) => entry.id === id);
}

interface SystemPluginState { disabled: Record<string, boolean>; }
function readSystemState(systemDir: string): SystemPluginState {
  const raw = readJsonFile(path.join(pluginsDirOf(systemDir), "state.json")) as SystemPluginState | undefined;
  return { disabled: raw?.disabled && typeof raw.disabled === "object" ? raw.disabled : {} };
}

export function isGloballyAvailable(systemDir: string, entry: PluginManifestEntry): boolean {
  return entry.installed && !entry.reason && !readSystemState(systemDir).disabled[entry.id];
}

export function setSystemPluginAvailable(systemDir: string, id: string, available: boolean): void {
  const disabled = { ...readSystemState(systemDir).disabled };
  if (available) delete disabled[id]; else disabled[id] = true;
  writeJsonAtomic(path.join(pluginsDirOf(systemDir), "state.json"), { disabled });
}

/** 用户没有插件开关：对所有会话是否生效，只由管理员的全局可用和默认开启决定。 */
export function isPluginActive(systemDir: string, entry: PluginManifestEntry): boolean {
  return isGloballyAvailable(systemDir, entry) && entry.defaultEnabled;
}

export interface LoadedPlugins {
  inline: InlineExtension[];
  allowedTools: string[];
  extensionPaths?: string[];
  skillPaths?: string[];
  promptPaths?: string[];
  themePaths?: string[];
  webEnabled?: boolean;
  webExtensionPaths?: string[];
}

/** 只解析本地已安装资源，不在会话启动时联网或自动安装缺失包。 */
export async function loadEnabledPluginExtensions(systemDir: string): Promise<LoadedPlugins> {
  const enabled = readPluginManifest(systemDir).filter((entry) => isPluginActive(systemDir, entry));
  const packages: PackageSource[] = enabled.map((entry) => ({
    ...(typeof entry.packageSource === "object" ? entry.packageSource : {}),
    source: entry.packageRoot!,
  }));
  const piDir = piDirOf(systemDir);
  const manager = new DefaultPackageManager({ cwd: piDir, agentDir: piDir, settingsManager: SettingsManager.inMemory({ packages }) });
  const resolved = await manager.resolve(async () => "skip");
  const roots = enabled.map((entry) => fs.realpathSync(entry.packageRoot!));
  const pathsOf = (resources: typeof resolved.extensions) => resources.filter((resource) => {
    if (!resource.enabled || resource.metadata.origin !== "package") return false;
    try {
      const real = fs.realpathSync(resource.path);
      return roots.some((root) => real === root || real.startsWith(root + path.sep));
    } catch { return false; }
  }).map((resource) => resource.path);
  const webRoot = enabled.find((entry) => entry.id === "pi-web-access")?.packageRoot;
  const extensionPaths = pathsOf(resolved.extensions);
  return {
    inline: [], allowedTools: [], extensionPaths,
    webExtensionPaths: webRoot ? pathsOf(resolved.extensions).filter((entry) => entry.startsWith(webRoot + path.sep)) : [],
    skillPaths: pathsOf(resolved.skills), promptPaths: pathsOf(resolved.prompts), themePaths: pathsOf(resolved.themes),
    webEnabled: enabled.some((entry) => entry.id === "pi-web-access"),
  };
}
