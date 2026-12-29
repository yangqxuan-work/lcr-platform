import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import { AuthFailure } from "../auth/routes.ts";
import type { ErfKeySentence, ErfRetrieveResponse, LegalEvidenceResponse, LegalRetrieval, LegalStatute } from "@lcr/shared";
import type { ErfClient } from "./client.ts";
import { splitParagraphs, type Paragraph } from "./paragraphs.ts";
import { LEVEL_WORDS, UNNAMED_CASE, evidenceKeySentences, toHits, validatedKeySentences } from "./present.ts";
import { renderAnswer, renderReport, type ReportDocMeta } from "./report.ts";
import { ASPECTS, MAX_FOLLOW_UPS, MAX_REFERENCE_CHARS, MAX_SUMMARY_CHARS, SIMILARITY_LEVELS, verifyComparison, type CaseTexts, type ComparisonSubmission } from "./verify.ts";

// 法律检索的 Agent 工具。检索来自 erf-server，案例原文按需读取，核验和报告是确定性代码。
// 发给大模型的只有案例标题、相关程度、裁判结果摘录和用户要读的原文段落，没有分数；
// 不会把整个候选集的全文一次性塞进上下文（每次读取有字数上限）。

export const ERF_SEARCH_TOOL_NAME = "erf_search_cases";
export const ERF_CONTEXT_TOOL_NAME = "erf_read_context";
export const ERF_READ_CASE_TOOL_NAME = "erf_read_case";
export const ERF_EVIDENCE_TOOL_NAME = "erf_get_evidence";
export const ERF_SUBMIT_TOOL_NAME = "erf_submit_comparison";
export const ERF_REPORT_TOOL_NAME = "erf_make_report";
export const ERF_FEEDBACK_TOOL_NAME = "erf_record_feedback";

/** 产品里注册的法律工具，包含从缓存读取关键句的证据工具。 */
export const LEGAL_TOOL_NAMES = [
  ERF_SEARCH_TOOL_NAME,
  ERF_CONTEXT_TOOL_NAME,
  ERF_READ_CASE_TOOL_NAME,
  ERF_EVIDENCE_TOOL_NAME,
  ERF_SUBMIT_TOOL_NAME,
  ERF_REPORT_TOOL_NAME,
  ERF_FEEDBACK_TOOL_NAME,
] as const;

const DEFAULT_TOP_K = 30;
const MAX_TOP_K = 50;
/** 一次 erf_read_case 最多返回的原文字数。 */
export const MAX_READ_CHARS = 5000;

type EvidenceSentence = LegalEvidenceResponse["sentences"][number];
type SubmitDetails = { ok: boolean; errors: string[] };

/** 一次对话里的检索状态：核验时只认本会话真的检索到过的案例，引文只认读到过的原文。 */
export class LegalSessionState {
  queryText: string | null = null;
  /** 关联的检索记录编号；会话里自己检索的为 null。 */
  historyId: string | null = null;
  /** 用户当前关注的案例（从某个案例发起追问时设置）。 */
  selectedDoc: string | null = null;
  readonly seenDocs = new Set<string>();
  readonly docs = new Map<string, ReportDocMeta>();
  readonly caseTexts = new Map<string, CaseTexts>();
  readonly evidence = new Map<string, EvidenceSentence[]>();
  /** 每个候选案情里的句子级关键句（Unicode 码点位置）。 */
  readonly keySentences = new Map<string, ErfKeySentence[]>();
  verified: ComparisonSubmission | null = null;
  /** 本会话里通过北大法宝核验的法条，报告只写这些。 */
  readonly verifiedStatutes = new Map<string, LegalStatute>();

  /** 换一次检索：上一次检索留下的案例、原文、核验结果一律作废。 */
  reset(): void {
    this.historyId = null;
    this.selectedDoc = null;
    this.seenDocs.clear();
    this.docs.clear();
    this.caseTexts.clear();
    this.evidence.clear();
    this.keySentences.clear();
    this.verified = null;
    this.verifiedStatutes.clear();
  }

  /** 绑定到一条检索记录；记录变了就是一次新的检索，从头开始。 */
  bind(search: LegalRetrieval, docId?: string): void {
    if (this.historyId !== search.id) {
      this.reset();
      this.historyId = search.id;
    }
    this.queryText = search.text;
    for (const hit of search.hits) {
      this.seenDocs.add(hit.doc_id);
      if (hit.key_sentences?.length) this.keySentences.set(hit.doc_id, hit.key_sentences);
      this.docs.set(hit.doc_id, { doc_id: hit.doc_id, ajName: hit.title, pjjg: hit.judgement, rank: hit.rank, level: hit.level });
    }
    if (docId !== undefined) this.selectedDoc = this.seenDocs.has(docId) ? docId : this.selectedDoc;
  }
}

export interface LegalToolOptions {
  erf: ErfClient;
  reportsDir: string;
  state?: LegalSessionState;
  now?: () => Date;
  /** 对话里检索完成后调用：存进检索历史并绑定会话，返回检索编号；不传就不存。 */
  onSearch?: (search: { text: string; crime: string[]; close: boolean; hits: ReturnType<typeof toHits>; source: "exact" | "reused" | "live" }) => string | null;
}

/** 反馈里的案情引用：有关联检索就用检索编号，否则用案情文本的哈希。 */
function queryRef(state: LegalSessionState): string {
  if (state.historyId) return `h:${state.historyId}`;
  return `free:${createHash("sha1").update(state.queryText ?? "").digest("hex").slice(0, 12)}`;
}

/** 回答里提到案例时用的链接写法，用户点一下就能打开案例。 */
export function caseLink(docId: string, title: string | undefined): string {
  return `[《${title || UNNAMED_CASE}》](#case-${docId})`;
}

function searchText(response: ErfRetrieveResponse, topK: number): string {
  const hits = toHits(response.candidates.slice(0, topK), response.matched.close);
  const lines = [`找到 ${hits.length} 个相关案例，按相关程度从高到低：`];
  if (!response.matched.close) lines.push("注意：案例库里没有与这段案情足够相近的案例，下面只是最接近的参考，回答时要说明参考价值有限。");
  for (const hit of hits) {
    lines.push(`${hit.rank}. ${caseLink(hit.doc_id, hit.title)} ${LEVEL_WORDS[hit.level]}`);
    lines.push(`   裁判结果：${hit.judgement || "数据源未提供"}`);
    const keys = hit.key_sentences ?? [];
    if (keys.length) lines.push(`   关键句 ${keys.length} 句，例如：${keys[0]!.text.length > 80 ? `${keys[0]!.text.slice(0, 79)}…` : keys[0]!.text}`);
  }
  lines.push("", "以上只是摘录。要比较或引用，先用 erf_get_evidence 读这个案例的全部关键句；引文必须从关键句或原文逐字摘抄。");
  return lines.join("\n");
}

/** 一个案例的关键句：裁判结果 + 按原文顺序排列的关键句，每句带事实类别。 */
/** 证据强度的文字档：与 ERF 的 level_of 同一套阈值（相对本篇最强一句 0.75 / 0.4）。 */
export function strengthWord(strength: number | null): string {
  if (strength === null) return "";
  return strength >= 0.75 ? "证据强" : strength >= 0.4 ? "证据中" : "证据弱";
}

function keySentenceText(docId: string, title: string, judgement: string, keys: readonly { text: string; aspect: string | null; stance?: string; strength?: number | null }[]): string {
  const lines = [`案例 ${caseLink(docId, title)}（以下都是数据源原文，可逐字引用）`, "", `【裁判结果】${judgement || "数据源未提供"}`, ""];
  if (keys.length === 0) lines.push("【关键句】这个案例没有标出关键句。需要细节时用 erf_read_case 读案情原文。");
  else {
    lines.push(`【关键句】共 ${keys.length} 句，按原文顺序：`);
    keys.forEach((key, index) => {
      const tags = [key.stance === "conflict" ? "差异" : "相似", key.aspect, strengthWord(key.strength ?? null)].filter(Boolean);
      lines.push(`${index + 1}. [${tags.join("·")}] ${key.text}`);
    });
    lines.push("", "关键句覆盖了案情里可供比较的事实。对比时以这些句子为准；只有关键句里确实没有、又必须核实的细节，才用 erf_read_case 读原文。");
  }
  return lines.join("\n");
}

const PART_WORDS = ["裁判结果", "案情", "全文"] as const;
type Part = (typeof PART_WORDS)[number];

interface PartRead {
  title: string;
  lines: string[];
  /** 本次读到的段落；标注只展示落在这些段里的。 */
  shown: Paragraph[];
  /** 没读完时，下一段的序号。 */
  next: number | null;
  total: number;
}

/** 读一块原文：按段落编号输出，累计不超过 budget 个字，至少给一段。 */
function readPart(title: string, text: string, prefix: "j" | "f", from: number, to: number | undefined, budget: number): PartRead {
  const all = splitParagraphs(text, prefix);
  if (all.length === 0) return { title, lines: [`【${title}】数据源未提供`], shown: [], next: null, total: 0 };
  const wanted = all.slice(Math.max(0, from - 1), to === undefined ? undefined : Math.max(from, to));
  const shown: Paragraph[] = [];
  let used = 0;
  for (const paragraph of wanted) {
    if (shown.length > 0 && used + paragraph.text.length > budget) break;
    shown.push(paragraph);
    used += paragraph.text.length;
  }
  const lines = [`【${title}】共 ${all.length} 段`, ...shown.map((paragraph) => `[${paragraph.id}] ${paragraph.text}`)];
  const last = shown.length ? Number(shown[shown.length - 1]!.id.slice(1)) : from - 1;
  const stop = to === undefined ? all.length : Math.min(to, all.length);
  const next = last < stop ? last + 1 : null;
  return { title, lines, shown, next, total: all.length };
}

export function createLegalTools(options: LegalToolOptions): { tools: ToolDefinition[]; state: LegalSessionState } {
  const { erf, reportsDir } = options;
  const state = options.state ?? new LegalSessionState();
  const now = options.now ?? (() => new Date());

  /** 案例原文：同一会话只取一次，核验和读取共用。 */
  async function loadCase(docId: string): Promise<CaseTexts> {
    const cached = state.caseTexts.get(docId);
    if (cached) return cached;
    const doc = await erf.caseDoc(docId);
    const texts: CaseTexts = { facts: doc.ajjbqk ?? "", judgement: doc.pjjg ?? "" };
    state.caseTexts.set(docId, texts);
    const previous = state.docs.get(docId) ?? { doc_id: docId };
    state.docs.set(docId, { ...previous, ajName: doc.ajName?.trim() || previous.ajName, pjjg: texts.judgement || previous.pjjg });
    return texts;
  }

  const search = defineTool({
    name: ERF_SEARCH_TOOL_NAME,
    label: "类案检索",
    description:
      "按用户描述的案情检索类案，返回每个案例的相关程度和裁判结果摘录。text 直接用用户给出的案情原文，不要改写、不要概括。" +
      "已经有关联检索（erf_read_context 能读到）时不要重新检索，也不要因为用户说「第 1 个案例」就重新检索；用户换了一段新案情才检索。",
    promptSnippet: "erf_search_cases：按案情检索类案，返回相关程度和裁判结果摘录",
    parameters: Type.Object({
      text: Type.String({ minLength: 2, maxLength: 6000, description: "用户描述的案情事实原文" }),
      top_k: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TOP_K, description: `返回几个案例，默认 ${DEFAULT_TOP_K}` })),
    }),
    async execute(_toolCallId, params) {
      const topK = params.top_k ?? DEFAULT_TOP_K;
      const response = await erf.retrieve({ query_text: params.text });
      if (state.queryText !== params.text || state.historyId !== null) state.reset();
      state.queryText = params.text;
      const hits = toHits(response.candidates.slice(0, topK), response.matched.close);
      const source = ({ cache_exact: "exact", cache_reused: "reused", live: "live" } as const)[response.served_from ?? "live"];
      const historyId = options.onSearch?.({ text: params.text, crime: response.matched.close ? response.matched.crime : [], close: response.matched.close, hits, source }) ?? null;
      if (historyId) state.historyId = historyId;
      for (const hit of hits) {
        state.seenDocs.add(hit.doc_id);
        if (hit.key_sentences?.length) state.keySentences.set(hit.doc_id, hit.key_sentences);
        const meta = response.candidates.find((candidate) => candidate.doc_id === hit.doc_id)?.meta;
        state.docs.set(hit.doc_id, { doc_id: hit.doc_id, ajName: meta?.ajName, pjjg: meta?.pjjg, rank: hit.rank, level: hit.level });
      }
      return { content: [{ type: "text", text: searchText(response, topK) }], details: { doc_ids: hits.map((hit) => hit.doc_id) } };
    },
  }) as unknown as ToolDefinition;

  const readContext = defineTool({
    name: ERF_CONTEXT_TOOL_NAME,
    label: "读取关联检索",
    description:
      "读取这次对话关联的检索：用户提交的案情原文、候选案例（名次、相关程度、裁判结果摘录）和用户当前关注的案例。" +
      "对话从某次检索发起、或用户提到「这个案例」「第 N 个案例」「我的案情」时先调用。",
    promptSnippet: "erf_read_context：读取关联的案情原文、候选案例和用户关注的案例",
    parameters: Type.Object({}),
    async execute() {
      if (!state.queryText) throw new Error("这次对话没有关联的检索。用户在对话里给了案情，就直接用 erf_search_cases 检索；没给就请用户先描述案情");
      const lines = ["用户提交的案情原文（我的案情记载，可逐字引用）：", state.queryText, ""];
      const ranked = [...state.docs.values()].sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));
      if (ranked.length === 0) lines.push("候选案例：还没有，先用 erf_search_cases 检索。");
      else {
        lines.push("候选案例：");
        for (const doc of ranked) {
          lines.push(`${doc.rank ?? "-"}. ${caseLink(doc.doc_id, doc.ajName)} ${doc.level ? LEVEL_WORDS[doc.level] : ""}`.trim());
          lines.push(`   裁判结果摘录：${doc.pjjg || "数据源未提供"}`);
        }
      }
      const selected = state.selectedDoc ? state.docs.get(state.selectedDoc) : undefined;
      lines.push("", selected ? `用户当前关注：第 ${selected.rank ?? "?"} 个案例 ${selected.doc_id}《${selected.ajName || UNNAMED_CASE}》。「这个案例」指它。` : "用户没有指定某个案例。");
      lines.push("名次只用来排序展示；读关键句用 erf_get_evidence，不要重新检索。回答里提到案例时照上面的链接写法写，用户可以点开。");
      return { content: [{ type: "text", text: lines.join("\n") }], details: undefined };
    },
  }) as unknown as ToolDefinition;

  const readCase = defineTool({
    name: ERF_READ_CASE_TOOL_NAME,
    label: "读取案例原文",
    description:
      "读取一个候选案例的原文，按段落编号返回：裁判结果（j1、j2…）和案情（f1、f2…）。每次最多返回约 5000 字，没读完会告诉你从哪一段继续。" +
      "先用 erf_get_evidence 读关键句；只有关键句里没有、又必须核实的细节才读原文。引文必须逐字摘抄。",
    promptSnippet: "erf_read_case：关键句不够时读案例原文，按段落编号定位",
    parameters: Type.Object({
      doc_id: Type.String({ maxLength: 128, description: "案例编号（来自检索结果或 erf_read_context）" }),
      part: Type.Optional(Type.Enum([...PART_WORDS], { description: "读哪一块，默认全文（先裁判结果，再案情）" })),
      from_paragraph: Type.Optional(Type.Integer({ minimum: 1, description: "从第几段开始（只对单独读裁判结果或案情有效）" })),
      to_paragraph: Type.Optional(Type.Integer({ minimum: 1, description: "读到第几段为止" })),
    }),
    async execute(_toolCallId, params) {
      if (!state.seenDocs.has(params.doc_id)) throw new Error("这个案例不在本次检索结果里，请先检索或用 erf_read_context 查看候选");
      const texts = await loadCase(params.doc_id);
      const part: Part = params.part ?? "全文";
      const from = part === "全文" ? 1 : params.from_paragraph ?? 1;
      const to = part === "全文" ? undefined : params.to_paragraph;
      const reads = { judgement: null as PartRead | null, facts: null as PartRead | null };
      let budget = MAX_READ_CHARS;
      if (part !== "案情") {
        reads.judgement = readPart("裁判结果", texts.judgement, "j", from, to, budget);
        budget -= reads.judgement.shown.reduce((sum, paragraph) => sum + paragraph.text.length, 0);
      }
      if (part !== "裁判结果") reads.facts = readPart("案情", texts.facts, "f", from, to, Math.max(budget, 0) || 1);
      const meta = state.docs.get(params.doc_id);
      const lines = [`案例 ${params.doc_id}《${meta?.ajName || UNNAMED_CASE}》（以下是数据源原文，可逐字引用）`];
      for (const read of [reads.judgement, reads.facts]) {
        if (!read) continue;
        lines.push("", ...read.lines);
        if (read.next !== null) lines.push(`（还有未读的段落：part=${read.title}，from_paragraph=${read.next} 继续读）`);
      }
      return { content: [{ type: "text", text: lines.join("\n") }], details: undefined };
    },
  }) as unknown as ToolDefinition;

  // 关键句工具：对比时模型只读关键句。关键句来自检索时的句子级打标，老记录没有时退回 ERF 句级证据。
  const getEvidence = defineTool({
    name: ERF_EVIDENCE_TOOL_NAME,
    label: "读取案例关键句",
    description:
      "读取一个候选案例的裁判结果和全部关键句（按原文顺序，带事实类别：犯罪行为、手段方式、数额数量、量刑情节等）。" +
      "对比、引用、回答案例细节时先调用它；关键句和裁判结果都是原文，可以逐字引用。",
    promptSnippet: "erf_get_evidence：读某案例的裁判结果和全部关键句",
    parameters: Type.Object({ doc_id: Type.String({ maxLength: 128, description: "案例编号（来自检索结果或 erf_read_context）" }) }),
    async execute(_toolCallId, params) {
      if (!state.seenDocs.has(params.doc_id)) throw new Error("这个案例不在本次检索结果里，请先检索或用 erf_read_context 查看候选");
      if (!state.queryText) throw new Error("还没有待检案情，请先检索");
      const texts = await loadCase(params.doc_id);
      let source = state.keySentences.get(params.doc_id);
      if (!source?.length) {
        try {
          const response = await erf.evidence({ doc_id: params.doc_id, query_text: state.queryText });
          state.evidence.set(params.doc_id, response.sentences);
          source = evidenceKeySentences(response);
        } catch (error) {
          if (!(error instanceof AuthFailure) || error.code !== "legal_precomputed_miss") throw error;
          source = [];
        }
      }
      const keys = validatedKeySentences(texts.facts, source);
      const title = state.docs.get(params.doc_id)?.ajName || UNNAMED_CASE;
      return { content: [{ type: "text", text: keySentenceText(params.doc_id, title, texts.judgement, keys) }], details: undefined };
    },
  }) as unknown as ToolDefinition;

  const point = Type.Object({
    aspect: Type.Optional(Type.Enum([...ASPECTS], { description: "这一点属于哪类事实" })),
    claim: Type.String({ minLength: 1, maxLength: 120, description: "一句话，把两案在这一点上的事实并排写清（如「两案都是砸破车窗盗取车内财物」「该案盗窃 14 辆摩托车、价值 120340 元，我的案情只有一部 2587 元的行车记录仪」）。只写记载的事实，数字必须在引文里" }),
    case_quote: Type.String({ minLength: 6, maxLength: 160, description: "这个案例原文的引文，从 erf_get_evidence 的关键句或 erf_read_case 的原文里逐字摘抄" }),
    query_quote: Type.Optional(Type.String({ maxLength: 160, description: "用户案情里对应的原文，逐字摘抄" })),
    sentence_index: Type.Optional(Type.Integer({ minimum: 0, description: "已停用，不再参与核验" })),
  });

  const submit = defineTool({
    name: ERF_SUBMIT_TOOL_NAME,
    label: "提交类案对比",
    description:
      "提交类案对比，由代码逐条核验。结构固定：summary（结论先行）→ 每个案例的 judgement（裁判结果）、similar（关键相同点）、different（关键差异）、reference（可参考之处）→ follow_ups（用户案情还需查清的事实）。" +
      "每个相同点、差异点都要有这个案例自己原文的逐字引文，标注事实类别；数字要在引文里；不得出现「应当判处」「必然」这类断言。" +
      "未通过会返回具体错误，按错误改完再提交。通过后返回按固定格式排好的回答，直接用它回复用户；也可以用 erf_make_report 生成报告。",
    promptSnippet: "erf_submit_comparison：提交类案对比并核验",
    parameters: Type.Object({
      summary: Type.String({ minLength: 1, maxLength: MAX_SUMMARY_CHARS, description: "结论先行，一到三句：哪个案例最值得参考、凭哪几个事实，其余案例为什么参考价值有限。不复述案情，不下法律结论" }),
      comparisons: Type.Array(
        Type.Object({
          doc_id: Type.String({ maxLength: 128 }),
          similarity: Type.Enum([...SIMILARITY_LEVELS], { description: "与用户案情的相似程度" }),
          judgement: Type.Optional(
            Type.Object({
              claim: Type.String({ minLength: 1, maxLength: 200, description: "该案实际怎么判，写清是哪位被告人" }),
              case_quote: Type.String({ minLength: 6, maxLength: 160, description: "裁判结果原文引文，逐字摘抄" }),
            }),
          ),
          similar: Type.Array(point, { maxItems: 4, description: "关键相同点，2 到 4 条，按影响参考判断的程度排序" }),
          different: Type.Array(point, { maxItems: 4, description: "关键差异，只写会改变参考判断的，1 到 4 条" }),
          reference: Type.String({ minLength: 1, maxLength: MAX_REFERENCE_CHARS, description: "可参考之处，一句话：这个案例在哪些事实条件下可以拿来对照（如「可对照放风分工和当场起获赃物的认定，不宜对照多次盗窃、累犯情节下的刑期」）" }),
          caveat: Type.Optional(Type.String({ maxLength: 120, description: "材料缺口，只在确实影响判断时写一句" })),
        }),
        { minItems: 1, maxItems: 8 },
      ),
      follow_ups: Type.Optional(Type.Array(Type.String({ maxLength: 80 }), { maxItems: MAX_FOLLOW_UPS, description: "用户案情里还需要查清、会改变参考判断的事实（如「是否有盗窃前科」「行车记录仪价格是否经鉴定」）" })),
    }),
    async execute(_toolCallId, params) {
      const submission = params as unknown as ComparisonSubmission;
      const result = await verifyComparison(submission, {
        seenDocs: state.seenDocs,
        queryText: state.queryText,
        caseTexts: async (docId) => {
          try {
            return await loadCase(docId);
          } catch {
            return null;
          }
        },
        otherCases: (exclude) => [...state.caseTexts].filter(([docId]) => docId !== exclude).map(([docId, texts]) => ({ docId, texts })),
      });
      if (!result.ok) {
        const text = `核验未通过，共 ${result.errors.length} 处，请逐条修改后重新提交：\n${result.errors.map((error, i) => `${i + 1}. ${error}`).join("\n")}`;
        const details: SubmitDetails = { ok: false, errors: result.errors };
        return { content: [{ type: "text", text }], details };
      }
      state.verified = submission;
      const details: SubmitDetails = { ok: true, errors: [] };
      const answer = renderAnswer({ submission, docs: state.docs });
      return {
        content: [{
          type: "text",
          text: "核验通过。下面是按固定格式排好的回答，直接把它作为回复发给用户（可以调整个别措辞，不要改结构、不要删引文、不要另加案情复述）：\n\n" + answer,
        }],
        details,
      };
    },
  }) as unknown as ToolDefinition;

  const makeReport = defineTool({
    name: ERF_REPORT_TOOL_NAME,
    label: "生成检索报告",
    description: "把最近一次通过核验的类案对比生成 HTML 检索报告，保存到报告目录。没有通过核验的对比时不能生成。",
    promptSnippet: "erf_make_report：生成类案检索报告",
    parameters: Type.Object({ title: Type.Optional(Type.String({ maxLength: 80, description: "报告标题，默认「类案检索报告」" })) }),
    async execute(_toolCallId, params) {
      if (!state.verified) throw new Error("还没有通过核验的类案对比，先用 erf_submit_comparison 提交并通过核验");
      const generatedAt = now();
      const html = renderReport({
        title: params.title?.trim() || "类案检索报告",
        generatedAt,
        queryText: state.queryText,
        submission: state.verified,
        docs: state.docs,
        statutes: [...state.verifiedStatutes.values()],
      });
      fs.mkdirSync(reportsDir, { recursive: true });
      const stamp = generatedAt.toISOString().replace(/[-:T]/g, "").slice(0, 12);
      const name = `类案检索报告-${stamp}.html`;
      fs.writeFileSync(path.join(reportsDir, name), html, "utf8");
      return { content: [{ type: "text", text: `报告已生成：reports/${name}。用户可以在「报告」里打开。` }], details: { path: name } };
    },
  }) as unknown as ToolDefinition;

  const feedback = defineTool({
    name: ERF_FEEDBACK_TOOL_NAME,
    label: "记录反馈",
    description: "用户明确说某个案例有用、没用时，记录下来。不要替用户判断，用户没表态就不要调用。",
    promptSnippet: "erf_record_feedback：记录用户对案例的反馈",
    parameters: Type.Object({
      doc_id: Type.String({ maxLength: 128 }),
      kind: Type.Enum(["useful", "useless"], { description: "有用 / 没用" }),
      note: Type.Optional(Type.String({ maxLength: 300 })),
    }),
    async execute(_toolCallId, params) {
      if (!state.seenDocs.has(params.doc_id)) throw new Error("这个案例不在本次检索结果里");
      await erf.feedback({ kind: params.kind, query_ref: queryRef(state), doc_id: params.doc_id, ...(params.note ? { note: params.note } : {}) });
      return { content: [{ type: "text", text: "已记录反馈。" }], details: undefined };
    },
  }) as unknown as ToolDefinition;

  const tools = [search, readContext, getEvidence, readCase, submit, makeReport, feedback];
  return { tools, state };
}
