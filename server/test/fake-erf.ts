import type {
  ErfCandidate,
  ErfCaseAnnotations,
  ErfRetrieveRequest,
  ErfRetrieveResponse,
  LegalEngine,
  LegalEvidenceRequest,
  LegalEvidenceResponse,
  LegalQuerySummary,
} from "@lcr/shared";
import type { ErfClient } from "../src/legal/client.ts";
import { AuthFailure } from "../src/auth/routes.ts";

// 测试用的检索服务：两个案例、几条评测案情，不连 erf-server。
// 响应里刻意带着得分、人工标签、评测案情编号这些内部字段，用来检查它们没有漏到浏览器和大模型。

export const FAKE_ENGINE: LegalEngine = {
  scorer: "lexical", weights_loaded: false, label: "词面演示打分器（ERF 权重未加载）",
  evidence_scale: "lexical_cosine_0_1",
  capabilities: { conflict_channel: false, opinion: false, token_attention: false, highlights: true },
};

export const FAKE_ENGINE_WITH_CONFLICT: LegalEngine = {
  ...FAKE_ENGINE,
  capabilities: { conflict_channel: true, opinion: false, token_attention: false, highlights: true },
};

export const QUERY_TEXT = "被告人张某于2023年5月趁夜撬开邻居家的门窗，盗走现金3000元及手机一部。案发后张某主动投案。";
export const MATCHED_QUERY_ID = "bench-query-7731";

const LONG_FRAUD_TEXT =
  "被告人赵某谎称可以代办贷款，先后骗取被害人周某、吴某、郑某人民币共计十二万元，用于偿还个人赌债。" +
  "案发后赵某被公安机关抓获，到案后如实供述了犯罪事实，但没有退赃。".repeat(10);

export const QUERIES: LegalQuerySummary[] = [
  { query_id: "q1", split: "eval", text: QUERY_TEXT, crime: ["盗窃罪"], n_candidates: 2 },
  { query_id: "q2", split: "eval", text: "被告人陈某多次入户盗窃，被抓获。", crime: ["盗窃罪"], n_candidates: 2 },
  { query_id: "q3", split: "test", text: LONG_FRAUD_TEXT, crime: ["诈骗罪", "赌博罪"], n_candidates: 2 },
  { query_id: "q4", split: "test", text: "没有罪名的案情。", crime: [], n_candidates: 2 },
];

export const DOCS: Record<string, { ajName: string; pjjg: string; ajjbqk: string; cpfxgc?: string }> = {
  d1: {
    ajName: "李某盗窃案",
    pjjg: "判处有期徒刑一年",
    ajjbqk: "被告人李某于2022年8月夜间撬开某住户的窗户进入室内，盗走现金3000元。案发后李某主动投案并如实供述。",
    cpfxgc: "本院认为，被告人李某以非法占有为目的，秘密窃取他人财物，数额较大，其行为已构成盗窃罪。",
  },
  d2: {
    ajName: "王某诈骗案",
    pjjg: "判处有期徒刑二年",
    ajjbqk: "被告人王某谎称可以代办贷款，骗取被害人5万元。王某归案后拒不退赃。",
  },
};

function sentencesOf(text: string) {
  const out: { index: number; text: string; char_span: [number, number] }[] = [];
  let start = 0;
  for (const part of text.split(/(?<=。)/)) {
    if (!part) continue;
    out.push({ index: out.length, text: part, char_span: [start, start + part.length] });
    start += part.length;
  }
  return out;
}

function evidenceOf(docId: string, engine: LegalEngine, queryText: string): LegalEvidenceResponse {
  const doc = DOCS[docId]!;
  const conflict = engine.capabilities?.conflict_channel === true;
  const sentences = sentencesOf(doc.ajjbqk).map((sentence, i) => ({
    ...sentence,
    e_pos: i === 0 ? 0.8 : 0.5,
    e_neg: conflict ? (i === 0 ? 0.1 : 0.6) : null,
    a_k: 0.5,
    level: (i === 0 ? "high" : "medium") as "high" | "medium",
    neg_level: conflict ? ((i === 0 ? "low" : "high") as "low" | "high") : null,
    highlights: i === 0 ? ([[0, 5]] as [number, number][]) : undefined,
  }));
  return {
    engine,
    doc_id: docId,
    sentences,
    query_id: null,
    query_text: queryText,
    K: 16,
    bag: { score: docId === "d1" ? 0.82 : 0.31, E_pos: null, E_neg: null, lam: 1 },
    coverage: { read_chars: doc.ajjbqk.length, total_chars: doc.ajjbqk.length, n_instances: sentences.length, n_instances_total: sentences.length, selection: "best_match" },
    top_support: sentences.map((sentence) => sentence.index),
    top_conflict: conflict ? sentences.slice(1).map((sentence) => sentence.index) : [],
    meta: { ajName: doc.ajName, pjjg: doc.pjjg },
  };
}

export interface FakeErfOptions {
  /** 引擎有没有反方证据通道。 */
  conflict?: boolean;
  /** 评测案情和输入是否足够相近。 */
  close?: boolean;
  /** 这次结果的来源，默认不带（老版本 erf-server）。 */
  servedFrom?: "cache_exact" | "cache_reused" | "live";
  /** 预计算模式下没有缓存：retrieve 抛 legal_precomputed_miss。 */
  precomputedMiss?: boolean;
  /** 让 /evidence 一调用就失败：案例详情不该再依赖它。 */
  evidenceDown?: boolean;
  /** 各案例的离线标注；没给的案例返回 null（没有标注）。 */
  annotations?: Record<string, ErfCaseAnnotations>;
}

export interface FakeErf extends ErfClient {
  feedbacks: unknown[];
  retrieves: ErfRetrieveRequest[];
  evidences: LegalEvidenceRequest[];
  queryCalls: number;
  evidenceCalls: number;
  annotationCalls: string[];
}

export function createFakeErf(options: FakeErfOptions = {}): FakeErf {
  const engine = options.conflict ? FAKE_ENGINE_WITH_CONFLICT : FAKE_ENGINE;
  const feedbacks: unknown[] = [];
  const retrieves: ErfRetrieveRequest[] = [];
  const evidences: LegalEvidenceRequest[] = [];
  const known = (docId: string) => {
    if (!DOCS[docId]) throw new Error(`案例 ${docId} 不存在`);
    return DOCS[docId]!;
  };
  const fake: FakeErf = {
    feedbacks,
    retrieves,
    evidences,
    queryCalls: 0,
    evidenceCalls: 0,
    annotationCalls: [],
    queries: async () => {
      fake.queryCalls += 1;
      return { engine, split: "all", count: QUERIES.length, queries: QUERIES };
    },
    caseDoc: async (docId) => {
      const doc = known(docId);
      return { doc_id: docId, ajName: doc.ajName, ajjbqk: doc.ajjbqk, pjjg: doc.pjjg, cpfxgc: doc.cpfxgc, n_chars: doc.ajjbqk.length };
    },
    retrieve: async (body): Promise<ErfRetrieveResponse> => {
      retrieves.push(body);
      if (options.precomputedMiss) throw new AuthFailure(409, "legal_precomputed_miss");
      const candidates: ErfCandidate[] = Object.keys(DOCS).map((docId, i) => {
        const evidence = evidenceOf(docId, engine, body.query_text ?? QUERY_TEXT);
        const first = evidence.sentences[0];
        return {
          doc_id: docId,
          rank: i + 1,
          level: i === 0 ? "high" : "low",
          score: evidence.bag.score,
          E_pos: 1.5,
          E_neg: 0.2,
          label: docId === "d1" ? 3 : 0,
          meta: evidence.meta,
          top_sentence: first ? { index: first.index, text: first.text } : null,
        };
      });
      return {
        engine,
        query_text: body.query_text ?? QUERY_TEXT,
        matched: { query_id: MATCHED_QUERY_ID, crime: ["盗窃罪"], similarity: options.close === false ? 0.2 : 0.91, close: options.close !== false },
        candidates,
        ...(options.servedFrom ? { served_from: options.servedFrom } : {}),
        timing_ms: { total: 12 },
      };
    },
    evidence: async (body) => {
      fake.evidenceCalls += 1;
      if (options.evidenceDown) throw new Error("evidence 接口不可用");
      evidences.push(body);
      known(body.doc_id);
      return evidenceOf(body.doc_id, engine, body.query_text ?? QUERY_TEXT);
    },
    feedback: async (body) => {
      feedbacks.push(body);
      return { ok: true };
    },
    annotations: async (docId) => {
      fake.annotationCalls.push(docId);
      return options.annotations?.[docId] ?? null;
    },
  };
  return fake;
}
