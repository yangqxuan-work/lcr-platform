import type {
  LegalCaseDetail,
  LegalExamplesResponse,
  LegalHistoryResponse,
  LegalRetrieval,
  LegalRetrieveRequest,
  LegalSessionCases,
  LegalUserFeedbackRequest,
  ReportContent,
} from "@lcr/shared";
import { ApiFailure, call } from "../api.ts";

// 类案检索接口（/api/legal/*）的前端封装。浏览器只拿到 packages/shared/src/legal-public.ts 里的类型。

const enc = encodeURIComponent;

export const legalApi = {
  examples: () => call<LegalExamplesResponse>("GET", "/api/legal/examples"),
  retrieve: (text: string) => call<LegalRetrieval>("POST", "/api/legal/retrieve", { text } satisfies LegalRetrieveRequest),
  history: () => call<LegalHistoryResponse>("GET", "/api/legal/history"),
  historyItem: (id: string) => call<LegalRetrieval>("GET", `/api/legal/history/${enc(id)}`),
  deleteHistory: (id: string) => call<void>("DELETE", `/api/legal/history/${enc(id)}`),
  caseDetail: (historyId: string, docId: string) =>
    call<LegalCaseDetail>("GET", `/api/legal/history/${enc(historyId)}/cases/${enc(docId)}`),
  sessionCases: (sessionId: string) => call<LegalSessionCases>("GET", `/api/legal/sessions/${enc(sessionId)}/cases`),
  feedback: (body: LegalUserFeedbackRequest) => call<unknown>("POST", "/api/legal/feedback", body),
};

/** 智能体生成的报告：路径相对用户的报告目录，内容由 /api/me/reports/content 返回。 */
export function reportContentUrl(path: string): string {
  return `/api/me/reports/content?path=${enc(path)}`;
}

export const fetchReport = (path: string) => call<ReportContent>("GET", reportContentUrl(path));

const ERROR_TEXT: Record<string, string> = {
  legal_service_unavailable: "检索服务暂时不可用，请稍后重试",
  legal_history_not_found: "没有找到这条检索记录",
  legal_case_not_found: "没有找到这个案例",
  legal_precomputed_miss: "没有找到与这段案情相近的刑事判例",
  legal_bad_request: "请求参数不合法，请检查输入后重试",
  legal_verification_failed: "核验未通过",
  unauthenticated: "登录已过期，请重新登录",
  untrusted_origin: "请求来源不被信任，请从站点首页重新打开",
  bad_request: "请求参数不合法，请检查输入后重试",
  not_found: "没有找到要查看的内容",
  network_error: "网络连接失败，请检查网络后重试",
};

/** 接口失败的中文说明。别的异常统一成一句，不把内部信息带到界面上。 */
export function legalErrorMessage(error: unknown): string {
  if (error instanceof ApiFailure) return ERROR_TEXT[error.code] ?? "操作失败，请稍后重试";
  return "操作失败，请稍后重试";
}

/** 本地演示模式下，这段案情没有预计算结果：界面给示例和重试，不当作故障。 */
export function isPrecomputedMiss(error: unknown): boolean {
  return error instanceof ApiFailure && error.code === ("legal_precomputed_miss" as never);
}

/** 检索服务没起来时界面要给「重试」；别的错误重试没有意义。 */
export function isServiceUnavailable(error: unknown): boolean {
  return error instanceof ApiFailure && (error.code === "legal_service_unavailable" || error.code === "network_error");
}
