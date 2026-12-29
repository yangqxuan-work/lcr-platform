// erf-server 的内部接口类型，只给平台后端和 Agent 工具用。
// 浏览器看到的类型在 legal-public.ts，那里没有得分、引擎、候选池这些字段。
// 字段与 erf-server 的真实响应一一对应；改动时先看 erf-server/erf_server/service.py。

import type { RelevanceLevel } from "./legal-public.ts";

export type LegalErrorCode =
  | "legal_service_unavailable"
  | "legal_query_not_found"
  | "legal_case_not_found"
  | "legal_history_not_found"
  | "legal_bad_request"
  | "legal_text_too_long"
  | "legal_precomputed_miss"
  | "legal_verification_failed";

/** POST /api/v1/retrieve：只给 query_text（用户案情）或只给 query_id（回归测试用）。 */
export interface ErfRetrieveRequest {
  query_text?: string;
  query_id?: string;
}

export interface ErfCandidate {
  doc_id: string;
  /** 候选集内的名次，从 1 开始。 */
  rank: number;
  /** 按名次分档：前 20% high，接着 40% medium，其余 low；得分为 0 的一律 low。 */
  level: RelevanceLevel;
  score: number;
  E_pos: number | null;
  E_neg: number | null;
  /** 评测人工等级 0-3，只用于后端评测，不得发给浏览器和大模型。 */
  label?: number | null;
  meta: { ajName?: string; pjjg?: string };
  /** 全文里与案情最相关的一句，已截短。 */
  top_sentence: { index: number; text: string } | null;
  /** 句子级关键句，位置是 Unicode 码点（Python 下标）。 */
  key_sentences?: ErfKeySentence[];
}

export interface ErfKeySentence {
  start: number;
  end: number;
  text: string;
  aspect: string | null;
  /** 这句是支持相似（support）还是体现差异（conflict）。 */
  stance?: "support" | "conflict";
  /** 证据强度，已归一化到本篇最强一句为 1，0–1。 */
  strength?: number | null;
}

export interface ErfRetrieveResponse {
  engine: LegalEngine;
  query_text: string;
  matched: {
    query_id: string;
    crime: string[];
    similarity: number;
    /** similarity 达到配置的最低相似度。 */
    close: boolean;
  };
  /** 匹配到的评测案情的候选案例（LeCaRD 每个案情 30 篇有标注的候选），已按得分排序。 */
  candidates: ErfCandidate[];
  /** 这次结果的来源；老版本 erf-server 不带这个字段。 */
  served_from?: "cache_exact" | "cache_reused" | "live";
  timing_ms?: Record<string, number>;
}

/** 打分引擎状态：权重没加载时前端必须显示 label，不能当成 ERF 的结果。 */
export interface LegalEngine {
  scorer: "lexical" | "erf";
  weights_loaded: boolean;
  label: string;
  evidence_scale?: string;
  capabilities?: {
    /** 是否有反方证据通道（e⁻）。词面演示打分器没有。 */
    conflict_channel: boolean;
    opinion: boolean;
    token_attention: boolean;
    highlights: boolean;
  };
}

export interface LegalQuerySummary {
  query_id: string;
  split: "train" | "eval" | "test";
  text: string;
  crime: string[];
  n_candidates: number;
}

export interface LegalQueriesResponse {
  engine: LegalEngine;
  split: string;
  count: number;
  queries: LegalQuerySummary[];
}

export interface LegalQueryDetail extends LegalQuerySummary {
  engine?: LegalEngine;
  /** 评测集的人工标注分布（3/2/1/0 各多少篇），只给界面看。 */
  label_counts?: Record<string, number>;
}

export interface LegalCoverage {
  read_chars: number;
  total_chars: number;
  /** 实际送入模型的句子数（上限 16）与全文句子数。 */
  n_instances: number;
  n_instances_total: number;
  selection: string;
}

export interface LegalTopEvidence {
  index: number;
  text: string;
  e_pos: number;
  e_neg?: number | null;
}

export interface LegalSearchResult {
  rank: number;
  bm25_rank: number | null;
  rank_shift: number | null;
  doc_id: string;
  /** 只有评测模式有：0-3 的人工相关性等级，只给界面看，不给大模型。 */
  label?: number | null;
  score: number;
  /** 词面演示打分器没有 E⁺/E⁻ 总量，为 null。 */
  E_pos: number | null;
  E_neg: number | null;
  top_evidence: LegalTopEvidence | null;
  coverage: LegalCoverage;
  meta: { ajName?: string; pjjg?: string };
}

export interface LegalSearchRequest {
  mode: "benchmark" | "free";
  query_id?: string;
  query_text?: string;
  pool_k?: number;
  top_k?: number;
  lambda_alpha?: number;
}

export interface LegalSearchResponse {
  engine: LegalEngine;
  mode: "benchmark" | "free";
  query_id: string | null;
  query_text: string;
  n_pool: number;
  n_scored: number;
  pool_k: number;
  top_k: number;
  lam: number;
  results: LegalSearchResult[];
  timing_ms?: Record<string, number>;
}

export interface LegalEvidenceSentence {
  index: number;
  text: string;
  /** 在 ajjbqk 全文里的字符区间 [start, end)。 */
  char_span: [number, number];
  e_pos: number;
  e_neg: number | null;
  a_k: number;
  opinion?: { b_pos: number; b_neg: number; u: number } | null;
  top_tokens?: { token: string; score: number }[];
  /** 句内与待检案情重合的片段，[start, end) 相对本句。 */
  highlights?: [number, number][];
  /** 支持证据 e_pos 相对本案全文最大值分档：≥0.75 high，≥0.4 medium，其余 low；最大值为 0 时全部 low。 */
  level?: RelevanceLevel;
  /** 反方证据 e_neg 的同样分档；引擎没有反方通道时为 null。 */
  neg_level?: RelevanceLevel | null;
}

export interface LegalEvidenceRequest {
  doc_id: string;
  query_id?: string;
  query_text?: string;
  lambda_alpha?: number;
}

export interface LegalEvidenceResponse {
  engine: LegalEngine;
  doc_id: string;
  query_id: string | null;
  query_text: string;
  K: number;
  sentences: LegalEvidenceSentence[];
  bag: { score: number; E_pos: number | null; E_neg: number | null; lam: number };
  coverage: LegalCoverage;
  top_support: number[];
  top_conflict: number[];
  label?: number | null;
  meta: { ajName?: string; pjjg?: string };
}

export interface LegalCaseDocument {
  doc_id: string;
  ajName?: string;
  ajjbqk: string;
  pjjg?: string;
  /** 本院认为（裁判分析过程）。 */
  cpfxgc?: string;
  /** 裁判文书全文（qw）。 */
  qw?: string;
  n_chars: number;
}

export type LegalFeedbackKind = "useful" | "useless" | "label_suspect";

export interface LegalFeedbackRequest {
  kind: LegalFeedbackKind;
  /** 评测案情编号，或自由检索时由后端生成的会话引用。 */
  query_ref: string;
  doc_id?: string;
  note?: string;
}

export interface LegalMetricsResponse {
  available: boolean;
  files?: { name: string; data?: unknown; error?: string }[];
  engine?: LegalEngine;
}

/** GET /api/v1/case/{doc_id}/annotations：离线标注，锚点是 ajjbqk 或 pjjg 里的字符区间。 */
export interface ErfAnnotationItem {
  tag: string;
  text: string;
  start: number;
  end: number;
  /** 标注落在哪个字段；老数据没有时按案情处理。 */
  field?: "ajjbqk" | "pjjg";
}

export interface ErfCaseAnnotations {
  doc_id: string;
  source_sha1: string;
  version: string;
  reviewed: boolean;
  items: ErfAnnotationItem[];
}
