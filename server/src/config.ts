import path from "node:path";
import { fileURLToPath } from "node:url";

// 所有运行参数都从环境变量读，默认值只适合本机调试。

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  /** SQLite 文件，固定在 dataDir 下。 */
  databaseFile: string;
  /** 销售端前端构建产物目录；不存在时只提供接口。 */
  webDistDir: string;
  /** 管理后台前端构建产物目录，挂在 /admin/；不存在时不提供。 */
  adminDistDir: string;
  /** 法律检索服务（erf-server）的地址，只由后端访问，浏览器不直连。 */
  erfUrl: string;
  /** 北大法宝接入配置文件（含 Token，只由后端读取）；不设置就不启用法条检索。 */
  pkulawConfigFile: string | null;
  /** 北大法宝每小时最多调用多少次，用来保护积分。 */
  pkulawMaxCallsPerHour: number;
  /** 仓库里的 agent/ 目录：系统提示词、技能、提示词模板、子 Agent。 */
  agentRoot: string;
  /** 服务级配置：Pi 全局目录、模型目录。只有服务进程能读。 */
  systemDir: string;
  /** 每个用户一个子目录，见 ADR D5。 */
  usersDir: string;
  /** 除本机名和 IP 字面量外，额外允许的主机名，例如内网域名。 */
  allowedHostnames: string[];
  /** 启用 HTTPS 后设为 true，会话 Cookie 带上 Secure。 */
  cookieSecure: boolean;
  sessionTtlMs: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function listFromEnv(value: string | undefined): string[] {
  return (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} 不是正整数：${value}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = Number(env.LCR_PORT ?? 30280);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`LCR_PORT 不是有效端口：${env.LCR_PORT}`);
  }
  const dataDir = path.resolve(env.LCR_DATA_DIR ?? path.join(REPO_ROOT, "data"));
  return {
    host: env.LCR_HOST ?? "127.0.0.1",
    port,
    dataDir,
    databaseFile: path.join(dataDir, "app.db"),
    webDistDir: path.resolve(env.LCR_WEB_DIST ?? path.join(REPO_ROOT, "apps/web/dist")),
    adminDistDir: path.resolve(env.LCR_ADMIN_DIST ?? path.join(REPO_ROOT, "apps/admin/dist")),
    erfUrl: (env.LCR_ERF_URL ?? "http://127.0.0.1:30190").replace(/\/+$/, ""),
    pkulawConfigFile: env.LCR_PKULAW_CONFIG?.trim() ? path.resolve(env.LCR_PKULAW_CONFIG.trim()) : null,
    pkulawMaxCallsPerHour: positiveInt(env.LCR_PKULAW_MAX_CALLS_PER_HOUR, 300, "LCR_PKULAW_MAX_CALLS_PER_HOUR"),
    agentRoot: path.join(REPO_ROOT, "agent"),
    systemDir: path.join(dataDir, "system"),
    usersDir: path.join(dataDir, "users"),
    allowedHostnames: listFromEnv(env.LCR_ALLOWED_HOSTS),
    cookieSecure: env.LCR_COOKIE_SECURE === "1",
    sessionTtlMs: 14 * DAY_MS,
  };
}
