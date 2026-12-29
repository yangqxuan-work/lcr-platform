import type {
  ErfRetrieveRequest,
  ErfCaseAnnotations,
  ErfRetrieveResponse,
  LegalCaseDocument,
  LegalEvidenceRequest,
  LegalEvidenceResponse,
  LegalFeedbackRequest,
  LegalQueriesResponse,
} from "@lcr/shared";
import { AuthFailure } from "../auth/routes.ts";

// erf-server 的 HTTP 客户端。浏览器和 Agent 工具都只通过后端访问它。

const DEFAULT_TIMEOUT_MS = 60_000;

export interface ErfClient {
  queries(params: { split?: string; limit?: number }): Promise<LegalQueriesResponse>;
  caseDoc(docId: string): Promise<LegalCaseDocument>;
  retrieve(body: ErfRetrieveRequest): Promise<ErfRetrieveResponse>;
  evidence(body: LegalEvidenceRequest): Promise<LegalEvidenceResponse>;
  feedback(body: LegalFeedbackRequest): Promise<Record<string, unknown>>;
  /** 离线标注；没有标注、或检索服务不提供这个接口时返回 null。 */
  annotations(docId: string): Promise<ErfCaseAnnotations | null>;
}

function unavailable(detail: string): AuthFailure {
  return new AuthFailure(502, "legal_service_unavailable", undefined, { message: detail.slice(0, 300) });
}

export function createErfClient(baseUrl: string, fetchImpl: typeof fetch = fetch): ErfClient {
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    } catch (error) {
      throw unavailable(`检索服务连接失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 404) {
      const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
      const missingQuery = path.startsWith("/api/v1/queries/") || body?.error?.code === "query_not_found";
      throw new AuthFailure(404, missingQuery ? "legal_query_not_found" : "legal_case_not_found");
    }
    if (response.status === 409) {
      const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
      if (body?.error?.code === "precomputed_miss") throw new AuthFailure(409, "legal_precomputed_miss");
      throw unavailable("检索服务返回 409");
    }
    if (response.status === 400 || response.status === 422) throw new AuthFailure(400, "legal_bad_request");
    if (!response.ok) throw unavailable(`检索服务返回 ${response.status}`);
    return (await response.json()) as T;
  }

  return {
    queries: ({ split, limit }) => {
      const search = new URLSearchParams();
      if (split) search.set("split", split);
      if (limit) search.set("limit", String(limit));
      const qs = search.toString();
      return call("GET", `/api/v1/queries${qs ? `?${qs}` : ""}`);
    },
    caseDoc: (docId) => call("GET", `/api/v1/case/${encodeURIComponent(docId)}`),
    retrieve: (body) => call("POST", "/api/v1/retrieve", body),
    evidence: (body) => call("POST", "/api/v1/evidence", body),
    feedback: (body) => call("POST", "/api/v1/feedback", body),
    annotations: async (docId) => {
      try {
        return await call<ErfCaseAnnotations>("GET", `/api/v1/case/${encodeURIComponent(docId)}/annotations`);
      } catch (error) {
        if (error instanceof AuthFailure && error.statusCode === 404) return null;
        throw error;
      }
    },
  };
}
