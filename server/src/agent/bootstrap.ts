import fs from "node:fs";
import path from "node:path";

// 进程级准备工作，必须在第一次 import Pi 和 pi-web-access 之前做完（ADR D5、D7）。
// Pi 在加载时读 PI_CODING_AGENT_DIR；pi-web-access 在加载时就算好配置文件路径。

/** 模型和搜索服务的 Key 只能来自每个用户自己的配置，进程环境里不能有。 */
export function isSecretEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (/_(API_KEY|TOKEN|TOKEN_FILE|SECRET|SECRET_ACCESS_KEY|ACCESS_KEY_ID)$/.test(upper)) return true;
  if (/_CREDENTIALS/.test(upper)) return true;
  return /^(ANTHROPIC_|OPENAI_|AWS_|AZURE_|GOOGLE_APPLICATION_CREDENTIALS|XIAOMI_)/.test(upper);
}

export function stripSecretEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed = Object.keys(env).filter(isSecretEnvName);
  for (const name of removed) delete env[name];
  return removed;
}

/** pi-web-access 的配置：只留 Exa 搜索、正文抓取和来源核对，其余功能全部关掉。 */
export const WEB_SEARCH_CONFIG = {
  provider: "exa",
  toolActivation: "eager",
  workflow: "none",
  webSearch: { allowedProviders: ["exa"] },
  tools: { getSearchContent: { enabled: false } },
  commands: {
    websearch: { enabled: false },
    curator: { enabled: false },
    search: { enabled: false },
    "google-account": { enabled: false },
  },
  image: { enabled: false },
  githubClone: { enabled: false },
  githubPrIssue: { enabled: false },
  youtube: { enabled: false },
  video: { enabled: false },
  pdf: { enabled: false },
  fetch: { defaultMode: "readable", allowedModes: ["readable"] },
  fetchRouting: { allowRemoteHostedProviders: false },
  curatorRemote: false,
  autoOpenBrowser: false,
  allowBrowserCookies: false,
  ssrf: { allowRanges: [], trustEnvProxy: false },
};

export function piDirOf(systemDir: string): string {
  return path.join(systemDir, "pi");
}

/** 设好环境变量、建好服务级目录、写好 web-search.json。可以重复调用。 */
export function bootstrapAgentEnv(systemDir: string, env: NodeJS.ProcessEnv = process.env): void {
  stripSecretEnv(env);
  const piDir = piDirOf(systemDir);
  fs.mkdirSync(piDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(systemDir, 0o700);
  fs.chmodSync(piDir, 0o700);
  env.PI_CODING_AGENT_DIR = piDir;
  env.PI_OFFLINE = "1";
  env.PI_TELEMETRY = "0";
  env.PI_SKIP_VERSION_CHECK = "1";
  const file = path.join(piDir, "web-search.json");
  fs.writeFileSync(file, JSON.stringify(WEB_SEARCH_CONFIG, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
