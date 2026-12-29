// 确定性核验（verification gate）：模型提交的类案对比必须逐条对得上原文，对不上就退回重写。
// 不调用模型。规则全部是代码，同样的输入每次得到同样的结论。
// 引文只认两处：该案例自己的裁判结果（pjjg）和案情全文（ajjbqk），以及用户提交的原案情。

export const SIMILARITY_LEVELS = ["高", "中", "低"] as const;
export type SimilarityLevel = (typeof SIMILARITY_LEVELS)[number];

export interface ComparisonPoint {
  /** 一句话的比较结论，如「两案都记载饮酒后发生冲突」。 */
  claim: string;
  /** 该案例原文里的引文（必须能在这个案例的案情或裁判结果里逐字找到）。 */
  case_quote: string;
  /** 用户案情里的引文，可选；给了就必须能在用户原案情里找到。 */
  query_quote?: string;
  /** 事实类别（犯罪行为、数额数量、量刑情节等），用来排列和汇总。 */
  aspect?: string;
  /** 旧版证据句编号，已不参与核验，仅为兼容旧会话保留。 */
  sentence_index?: number;
}

/** 该案例的裁判结果陈述：必须引用 pjjg 原文。 */
export interface JudgementStatement {
  claim: string;
  case_quote: string;
}

export interface CaseComparison {
  doc_id: string;
  similarity: SimilarityLevel;
  /** 该案的裁判结果；数据源有裁判结果时必填，没有时不要写。 */
  judgement?: JudgementStatement;
  similar: ComparisonPoint[];
  different: ComparisonPoint[];
  /** 可参考之处：这个案例在哪些事实条件下可以拿来对照（一句话）。 */
  reference?: string;
  caveat?: string;
}

export interface ComparisonSubmission {
  /** 结论先行：哪个案例最值得参考、为什么，一到三句。 */
  summary: string;
  comparisons: CaseComparison[];
  /** 用户案情里还需要查清、会改变参考判断的事实，最多 5 条。 */
  follow_ups?: string[];
}

/** 一个案例的两块原文，缺失的字段是空字符串。 */
export interface CaseTexts {
  facts: string;
  judgement: string;
}

export interface VerifyContext {
  /** 本会话检索或读取过的案例编号。 */
  seenDocs: ReadonlySet<string>;
  /** 案例原文；取不到返回 null。 */
  caseTexts(docId: string): Promise<CaseTexts | null>;
  /** 本会话已读过原文的其他案例，用来识别把 A 案的话写成 B 案。 */
  otherCases?(excludeDocId: string): { docId: string; texts: CaseTexts }[];
  /** 用户提交的案情原文。 */
  queryText: string | null;
}

export interface VerifyResult {
  ok: boolean;
  errors: string[];
}

export const MIN_QUOTE_CHARS = 6;
export const MAX_QUOTE_CHARS = 160;
export const MAX_CASES_PER_SUBMISSION = 8;
export const MAX_POINTS_PER_SIDE = 4;
export const MAX_SUMMARY_CHARS = 300;
export const MAX_REFERENCE_CHARS = 160;
export const MAX_FOLLOW_UPS = 5;
/** 关键句和对比点共用的事实类别。 */
export const ASPECTS = ["犯罪行为", "手段方式", "犯罪对象", "数额数量", "危害后果", "主观方面", "主体身份", "量刑情节", "到案与赔偿"] as const;

/** 检索线索不是法律意见：这些断言式措辞一律退回。 */
const CONCLUSORY_PATTERNS: readonly RegExp[] = [
  /应当判处|应判处|应当判决|应判决|应当认定|应认定/,
  /将被判|将会被判|预计判|大概率判|可判处|量刑为/,
  /必然|一定会|肯定会|稳赢|胜诉|败诉|保证/,
  /建议(起诉|辩护|上诉)|你应当|您应当/,
];

const ARABIC_NUMBER = /\d+(?:\.\d+)?/g;
const CN_QUANTITY = /[一二三四五六七八九十百千万两]+(?:元|年|个月|月|次|人|岁|日|天|克|斤|辆|台|份|处)/g;

export function normalizeForMatch(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, "");
}

function numbersIn(text: string): string[] {
  const normalized = text.normalize("NFKC");
  return [...(normalized.match(ARABIC_NUMBER) ?? []), ...(normalized.match(CN_QUANTITY) ?? [])];
}

export function findConclusory(text: string): string | null {
  const normalized = text.normalize("NFKC");
  for (const pattern of CONCLUSORY_PATTERNS) {
    const hit = pattern.exec(normalized);
    if (hit) return hit[0];
  }
  return null;
}

const DEFENDANT = /被告人([一-龥]{2,5}?)(?=犯|被|因|的|与|和|在|持|先|对|于|曾|又|系|，|。|；|、|：|\s|$)/g;

/** 案例原文里出现的被告人称谓，用来防止把 A 的结果写成 B 的。 */
export function defendantNames(texts: CaseTexts): string[] {
  const names = new Set<string>();
  for (const text of [texts.judgement, texts.facts]) for (const match of text.normalize("NFKC").matchAll(DEFENDANT)) names.add(match[1]!);
  return [...names];
}

function claimErrors(where: string, claim: string, quotes: string[], errors: string[], names: string[]): void {
  if (!claim) errors.push(`${where}：缺少 claim`);
  const quoted = normalizeForMatch(quotes.join(""));
  for (const name of names) {
    if (claim.includes(name) && !quoted.includes(name)) errors.push(`${where}：claim 写到「${name}」，但引文里没有这个人，请引用写明该被告人的原文，不要把别人的内容写到他名下`);
  }
  const supported = new Set(quotes.flatMap(numbersIn));
  for (const number of numbersIn(claim)) {
    if (!supported.has(number)) errors.push(`${where}：claim 里的数字或金额「${number}」没有出现在引文里，数字必须有原文依据`);
  }
  const conclusory = findConclusory(claim);
  if (conclusory) errors.push(`${where}：claim 含断言式措辞「${conclusory}」，检索线索只能描述案例里写了什么`);
}

function quoteLength(where: string, quote: string, errors: string[]): boolean {
  if (quote.length >= MIN_QUOTE_CHARS && quote.length <= MAX_QUOTE_CHARS) return true;
  errors.push(`${where}：case_quote 要在 ${MIN_QUOTE_CHARS} 到 ${MAX_QUOTE_CHARS} 字之间（现在 ${quote.length} 字）`);
  return false;
}

/** 引文在不在这个案例里；不在时看看是不是别的案例的话。 */
function locate(where: string, quote: string, docId: string, texts: CaseTexts, ctx: VerifyContext, fields: (keyof CaseTexts)[], errors: string[]): void {
  if (fields.some((field) => normalizeForMatch(texts[field]).includes(quote))) return;
  const owner = ctx.otherCases?.(docId).find((other) => fields.some((field) => normalizeForMatch(other.texts[field]).includes(quote)));
  if (owner) errors.push(`${where}：这段引文出自案例 ${owner.docId}，不是 ${docId}，不能把别的案例的内容写成这个案例`);
  else errors.push(`${where}：case_quote 在案例 ${docId} 的原文里逐字找不到，请从读取到的原文原样摘抄，不要改写`);
}

function checkPoint(where: string, point: ComparisonPoint, docId: string, texts: CaseTexts, ctx: VerifyContext, errors: string[]): void {
  const claim = (point.claim ?? "").trim();
  const quote = normalizeForMatch(point.case_quote ?? "");
  if (quoteLength(where, quote, errors)) locate(where, quote, docId, texts, ctx, ["facts", "judgement"], errors);
  if (point.query_quote) {
    const queryQuote = normalizeForMatch(point.query_quote);
    if (!ctx.queryText) errors.push(`${where}：没有可核对的用户案情，query_quote 无法使用`);
    else if (!normalizeForMatch(ctx.queryText).includes(queryQuote)) errors.push(`${where}：query_quote 在用户提交的案情里逐字找不到`);
  }
  claimErrors(where, claim, [point.case_quote ?? "", point.query_quote ?? ""], errors, defendantNames(texts));
}

function checkJudgement(head: string, statement: JudgementStatement | undefined, docId: string, texts: CaseTexts, ctx: VerifyContext, errors: string[]): void {
  const where = `${head}.judgement`;
  if (!texts.judgement.trim()) {
    if (statement) errors.push(`${where}：数据源没有这个案例的裁判结果，不要写裁判结果陈述，需要时只说「数据源未提供」`);
    return;
  }
  if (!statement) {
    errors.push(`${where}：缺少裁判结果。先写这个案例实际怎么判，并从裁判结果原文逐字引用`);
    return;
  }
  const quote = normalizeForMatch(statement.case_quote ?? "");
  if (quoteLength(where, quote, errors)) locate(where, quote, docId, texts, ctx, ["judgement"], errors);
  claimErrors(where, (statement.claim ?? "").trim(), [statement.case_quote ?? ""], errors, defendantNames(texts));
}

export async function verifyComparison(submission: ComparisonSubmission, ctx: VerifyContext): Promise<VerifyResult> {
  const errors: string[] = [];
  const summary = (submission.summary ?? "").trim();
  const conclusory = findConclusory(summary);
  if (!summary) errors.push("summary：缺少结论。先用一到三句话说明哪个案例最值得参考、为什么");
  if ([...summary].length > MAX_SUMMARY_CHARS) errors.push(`summary：结论最多 ${MAX_SUMMARY_CHARS} 字，只写最重要的判断，细节放到各案例里`);
  if (conclusory) errors.push(`summary：含断言式措辞「${conclusory}」，不能替用户下法律结论`);
  const followUps = submission.follow_ups ?? [];
  if (followUps.length > MAX_FOLLOW_UPS) errors.push(`follow_ups：最多 ${MAX_FOLLOW_UPS} 条，只写会改变参考判断的事实`);
  followUps.forEach((item, i) => {
    const hit = findConclusory(item);
    if (hit) errors.push(`follow_ups[${i}]：含断言式措辞「${hit}」`);
  });
  if (!submission.comparisons?.length) errors.push("comparisons：至少要对比一个案例");
  if ((submission.comparisons?.length ?? 0) > MAX_CASES_PER_SUBMISSION) errors.push(`comparisons：一次最多对比 ${MAX_CASES_PER_SUBMISSION} 个案例`);

  const seen = new Set<string>();
  for (const [i, comparison] of (submission.comparisons ?? []).entries()) {
    const head = `comparisons[${i}]（${comparison.doc_id}）`;
    if (seen.has(comparison.doc_id)) errors.push(`${head}：案例重复`);
    seen.add(comparison.doc_id);
    if (!ctx.seenDocs.has(comparison.doc_id)) {
      errors.push(`${head}：本会话没有检索到这个案例，不能凭空引用`);
      continue;
    }
    const texts = await ctx.caseTexts(comparison.doc_id);
    if (texts === null) {
      errors.push(`${head}：取不到案例原文，无法核验`);
      continue;
    }
    const similar = comparison.similar ?? [];
    const different = comparison.different ?? [];
    checkJudgement(head, comparison.judgement, comparison.doc_id, texts, ctx, errors);
    if (similar.length + different.length === 0) errors.push(`${head}：没有任何带引文的相同点或不同点`);
    if (similar.length > MAX_POINTS_PER_SIDE || different.length > MAX_POINTS_PER_SIDE) errors.push(`${head}：相同点、不同点各最多 ${MAX_POINTS_PER_SIDE} 条`);
    similar.forEach((point, j) => checkPoint(`${head}.similar[${j}]`, point, comparison.doc_id, texts, ctx, errors));
    different.forEach((point, j) => checkPoint(`${head}.different[${j}]`, point, comparison.doc_id, texts, ctx, errors));
    const reference = (comparison.reference ?? "").trim();
    if (!reference) errors.push(`${head}.reference：缺少「可参考之处」。用一句话写这个案例在哪些事实条件下可以拿来对照`);
    else if ([...reference].length > MAX_REFERENCE_CHARS) errors.push(`${head}.reference：最多 ${MAX_REFERENCE_CHARS} 字`);
    const referenceHit = reference ? findConclusory(reference) : null;
    if (referenceHit) errors.push(`${head}.reference：含断言式措辞「${referenceHit}」`);
    for (const [side, list] of [["similar", similar], ["different", different]] as const) {
      list.forEach((point, j) => {
        if (point.aspect !== undefined && !(ASPECTS as readonly string[]).includes(point.aspect)) {
          errors.push(`${head}.${side}[${j}].aspect：只能是 ${ASPECTS.join("、")} 之一`);
        }
      });
    }
    const caveatHit = comparison.caveat ? findConclusory(comparison.caveat) : null;
    if (caveatHit) errors.push(`${head}.caveat：含断言式措辞「${caveatHit}」`);
  }
  return { ok: errors.length === 0, errors };
}
