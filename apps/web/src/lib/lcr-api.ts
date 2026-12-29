import type { KeyGroupSummary, KeysResponse, ReportsResponse } from "@lcr/shared";
import { call } from "../api.ts";
import type { AskContext } from "./ask-context.ts";

// 本平台自己的接口（pi-web 没有的）：我的 Key、我的报告。形状见各自的服务端路由。
// 对话相关的接口沿用 pi-web 的写法（components、hooks 里直接 fetch），不经过这里。
// 类案检索的接口在 legal-api.ts。

/** 检索工作台要把一句话交给智能体时广播，AppShell 据此开新对话并预填。detail: { prompt }。 */
export const ASK_AGENT_EVENT = "lcr:ask-agent";

export interface AskAgentDetail {
  prompt: string;
  /** 从检索结果进入时带上的上下文：对话里显示成卡片，发送第一条消息时把案情接在后面。 */
  context?: AskContext;
}

/** 把一句话交给智能体：由 AppShell 开新对话并预填，不会自动发送。 */
export function askAgent(prompt: string, context?: AskContext): void {
  window.dispatchEvent(new CustomEvent<AskAgentDetail>(ASK_AGENT_EVENT, { detail: { prompt, context } }));
}

export const lcrApi = {
  keys: () => call<KeysResponse>("GET", "/api/me/keys"),
  setKey: (groupId: string, key: string) => call<KeyGroupSummary>("PUT", `/api/me/keys/${encodeURIComponent(groupId)}`, { key }),
  deleteKey: (groupId: string) => call<{ ok: true }>("DELETE", `/api/me/keys/${encodeURIComponent(groupId)}`),
  reports: () => call<ReportsResponse>("GET", "/api/me/reports"),
};

/** 报告在文件接口里的虚拟路径，FileViewer 用它打开（见 server/src/agent/files.ts）。 */
export function reportFilePath(relPath: string): string {
  return `/workspace/reports/${relPath.replace(/^\/+/, "")}`;
}
