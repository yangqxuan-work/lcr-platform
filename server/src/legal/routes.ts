import type { FastifyInstance } from "fastify";
import type {
  LegalCaseDetail,
  LegalExamplesResponse,
  LegalHistoryResponse,
  LegalRetrieval,
  LegalRetrieveRequest,
  LegalUserFeedbackRequest,
} from "@lcr/shared";
import type { Database } from "../db.ts";
import { AuthFailure, sendError } from "../auth/routes.ts";
import type { ErfClient } from "./client.ts";
import { createSearch, deleteSearch, getSearch, listSearches } from "./history.ts";
import { toCaseDetail, toExamples, toHits } from "./present.ts";
import { sessionCases } from "./context.ts";

// 前端访问类案检索的入口：/api/legal/*。登录由全局钩子保证。
// 返回给浏览器的都是 present.ts 整理过的结果，得分、引擎、候选池这些内部字段不会出现。

const ID_PATTERN = "^[A-Za-z0-9_.\\-]{1,128}$";
const MIN_TEXT = 2;
const MAX_TEXT = 6000;

const SOURCE_OF = { cache_exact: "exact", cache_reused: "reused", live: "live" } as const;

const idParams = {
  type: "object",
  properties: { id: { type: "string", pattern: ID_PATTERN } },
  required: ["id"],
  additionalProperties: false,
} as const;

const caseParams = {
  type: "object",
  properties: { id: { type: "string", pattern: ID_PATTERN }, docId: { type: "string", pattern: ID_PATTERN } },
  required: ["id", "docId"],
  additionalProperties: false,
} as const;

const retrieveBody = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
} as const;

const feedbackBody = {
  type: "object",
  properties: {
    history_id: { type: "string", pattern: ID_PATTERN },
    doc_id: { type: "string", pattern: ID_PATTERN },
    kind: { enum: ["useful", "useless"] },
    note: { type: "string", maxLength: 500 },
  },
  required: ["history_id", "kind"],
  additionalProperties: false,
} as const;

export function registerLegalRoutes(app: FastifyInstance, { erf, db }: { erf: ErfClient; db: Database }): void {
  // 示例来自案例库里的评测案情，进程内只取一次；失败时不缓存，下次再试。
  let examples: Promise<LegalExamplesResponse> | null = null;
  const loadExamples = async (): Promise<LegalExamplesResponse> => {
    const { queries } = await erf.queries({ split: "all", limit: 200 });
    return { examples: toExamples(queries) };
  };

  app.get("/api/legal/examples", async (): Promise<LegalExamplesResponse> => {
    if (!examples) {
      examples = loadExamples().catch((error: unknown) => {
        examples = null;
        throw error;
      });
    }
    return examples;
  });

  app.post<{ Body: LegalRetrieveRequest }>("/api/legal/retrieve", { schema: { body: retrieveBody } }, async (request): Promise<LegalRetrieval> => {
    // 只去掉首尾空白；段落、标点和换行原样保存、原样回显。
    const text = request.body.text.trim();
    const length = [...text].length;
    if (length < MIN_TEXT) throw new AuthFailure(400, "legal_bad_request");
    if (length > MAX_TEXT) throw new AuthFailure(400, "legal_text_too_long");
    const result = await erf.retrieve({ query_text: text });
    return createSearch(db, request.user!.id, {
      text,
      crime: result.matched.close ? result.matched.crime : [],
      close: result.matched.close,
      hits: toHits(result.candidates, result.matched.close),
      source: SOURCE_OF[result.served_from ?? "live"],
    });
  });

  // 对话关联的候选案例：只给案例名、名次和相关程度，对话里的案例名据此变成可点开的链接。
  app.get<{ Params: { id: string } }>("/api/legal/sessions/:id/cases", { schema: { params: idParams } }, async (request) => sessionCases(db, request.user!.id, request.params.id));

  app.get("/api/legal/history", async (request): Promise<LegalHistoryResponse> => ({ items: listSearches(db, request.user!.id) }));

  app.get<{ Params: { id: string } }>("/api/legal/history/:id", { schema: { params: idParams } }, async (request, reply) => {
    const search = getSearch(db, request.user!.id, request.params.id);
    if (!search) return sendError(reply, 404, "legal_history_not_found");
    return search satisfies LegalRetrieval;
  });

  app.delete<{ Params: { id: string } }>("/api/legal/history/:id", { schema: { params: idParams } }, async (request, reply) => {
    if (!deleteSearch(db, request.user!.id, request.params.id)) return sendError(reply, 404, "legal_history_not_found");
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string; docId: string } }>(
    "/api/legal/history/:id/cases/:docId",
    { schema: { params: caseParams } },
    async (request, reply) => {
      const search = getSearch(db, request.user!.id, request.params.id);
      if (!search) return sendError(reply, 404, "legal_history_not_found");
      const hit = search.hits.find((item) => item.doc_id === request.params.docId);
      if (!hit) return sendError(reply, 404, "legal_case_not_found");
      // 有句子级关键句就只读原文；老记录没有时才去取 ERF 句级证据。
      const [caseDoc, evidence] = await Promise.all([
        erf.caseDoc(hit.doc_id),
        hit.key_sentences?.length ? Promise.resolve(null) : erf.evidence({ doc_id: hit.doc_id, query_text: search.text }).catch(() => null),
      ]);
      return toCaseDetail({ hit, caseDoc, evidence }) satisfies LegalCaseDetail;
    },
  );

  app.post<{ Body: LegalUserFeedbackRequest }>("/api/legal/feedback", { schema: { body: feedbackBody } }, async (request, reply) => {
    const { history_id, doc_id, kind, note } = request.body;
    const search = getSearch(db, request.user!.id, history_id);
    if (!search) return sendError(reply, 404, "legal_history_not_found");
    if (doc_id !== undefined && !search.hits.some((hit) => hit.doc_id === doc_id)) return sendError(reply, 404, "legal_case_not_found");
    await erf.feedback({ kind, query_ref: `h:${history_id}`, doc_id, note });
    return { ok: true };
  });
}
