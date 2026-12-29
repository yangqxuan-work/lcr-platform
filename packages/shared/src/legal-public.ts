// 浏览器能看到的法律检索类型。这里刻意没有得分、概率、引擎、候选池、λ、覆盖字数、人工标签：
// 那些只存在于 erf-server 和平台后端，/api/legal/* 在出口处就已经去掉。

/** 相关性等级：high=高度相关，medium=相关，low=可参考。 */
export type RelevanceLevel = "high" | "medium" | "low";

export interface LegalHit {
  doc_id: string;
  /** 在候选案例里的名次，从 1 开始；只用来排序展示。 */
  rank: number;
  level: RelevanceLevel;
  title: string;
  /** 完整裁判结果原文；数据源没有裁判结果时为空字符串。 */
  judgement: string;
  /** 代表性关键句，可能为空。 */
  top_sentence: { index: number; text: string } | null;
  /** 案情里与待检案情相关的关键句（原文区间）；没有打标时省略。 */
  key_sentences?: LegalKeySentence[];
}

/**
 * 案情原文里的一句关键句。检索结果（LegalHit）里的 start/end 是 Unicode 码点位置；
 * 案例详情（LegalCaseDetail）里已换成 JS 字符串下标，可以直接 slice。
 */
export interface LegalKeySentence {
  text: string;
  start: number;
  end: number;
  /** 事实类别，例如「犯罪行为」「数额数量」「量刑情节」；没有分类时为 null。 */
  aspect: string | null;
  /** 支持相似，或体现差异。 */
  stance: "support" | "conflict";
  /**
   * 证据强度：这句的证据值除以本篇最强一句的证据值，0–1。
   * 只给界面画强弱用，不是概率，也不对应整篇得分。没有强度（旧记录）时为 null。
   */
  strength: number | null;
}

/** 这次候选的来源，只在后端和测试里使用，界面不显示。 */
export type RetrievalSource = "exact" | "reused" | "live" | "history";

/** 一次检索：POST /api/legal/retrieve 的返回，也是历史记录里存的快照。 */
export interface LegalRetrieval {
  id: string;
  /** 用户输入的案情原文，一字不改。 */
  text: string;
  /** 与案情最相近的罪名，可能为空。 */
  crime: string[];
  /** false 表示案例库里没有足够相近的案情，列表只是最接近的参考。 */
  close: boolean;
  created_at: number;
  source: RetrievalSource;
  hits: LegalHit[];
}

export interface LegalHistoryItem {
  id: string;
  title: string;
  crime: string[];
  created_at: number;
}

export interface LegalHistoryResponse {
  items: LegalHistoryItem[];
}

/** GET /api/legal/history/:id/cases/:docId：案例详情只有两块正文，都是数据源原文。 */
export interface LegalCaseDetail {
  doc_id: string;
  title: string;
  level: RelevanceLevel;
  /** 完整的裁判结果（pjjg）；数据源没有时为空字符串，页面写「数据源未提供」。 */
  judgement: string;
  /** 完整的案情全文（ajjbqk），保持原文顺序；数据源没有时为空字符串。 */
  facts: string;
  /** 本院认为（cpfxgc）。 */
  reasoning: string;
  /** 裁判文书全文（qw）。 */
  full_text: string;
  /** 案情里的关键句，已对过原文，按出现顺序。 */
  key_sentences: LegalKeySentence[];
}

/** GET /api/legal/sessions/:id/cases：对话关联的候选案例，用来把回答里的案例名变成链接。 */
export interface LegalSessionCases {
  history_id: string | null;
  cases: Array<{ doc_id: string; rank: number; level: RelevanceLevel; title: string }>;
}

/** 对话关联的检索：服务端按当前用户权限回读原案情和案例，题面里不再拼案情原文。 */
export interface LegalChatContext {
  history_id: string;
  /** 针对某个案例发起时带上。 */
  doc_id?: string;
}

export interface LegalExample {
  title: string;
  text: string;
}

export interface LegalExamplesResponse {
  examples: LegalExample[];
}

export interface LegalRetrieveRequest {
  text: string;
}

export interface LegalUserFeedbackRequest {
  history_id: string;
  doc_id?: string;
  kind: "useful" | "useless";
  note?: string;
}

/** 一条可能适用的法条，来自北大法宝，只含现行有效的条文。 */
export interface LegalStatute {
  /** 列表里的稳定键。 */
  id: string;
  /** 法规全称，例如「中华人民共和国刑法(2023修正)」。 */
  law: string;
  /** 条号，例如「第二百六十四条」。 */
  article: string;
  /** 效力层级：法律、司法解释、行政法规等。 */
  kind: string;
  /** 条文原文。 */
  text: string;
  /** 制定机关，可能为空字符串。 */
  issued_by: string;
  /** 北大法宝上的原文链接。 */
  url: string;
}

/** 对话里法条卡片的展示字段：不含内部编号，可直接发给浏览器。 */
export type LegalStatuteCardItem = Omit<LegalStatute, "id">;

/** 法条工具结果里的展示数据（服务端脱敏后发给浏览器）。 */
export type LegalStatuteDetails =
  | {
      kind: "statutes";
      action: "find";
      query: { crime?: string; textPreview: string };
      statutes: LegalStatuteCardItem[];
    }
  | {
      kind: "statutes";
      action: "get";
      query: { law_title: string; article_number: string };
      statute: LegalStatuteCardItem | null;
    }
  | {
      kind: "statutes";
      action: "verify";
      checks: Array<{
        law_title: string;
        article_number: string;
        status: "matched" | "not_found" | "uncertain";
        note: string | null;
        statute: LegalStatuteCardItem | null;
      }>;
    };
