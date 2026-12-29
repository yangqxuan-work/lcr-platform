import type {
  ErfCandidate,
  ErfKeySentence,
  LegalCaseDetail,
  LegalCaseDocument,
  LegalEvidenceResponse,
  LegalEvidenceSentence,
  LegalExample,
  LegalHit,
  LegalKeySentence,
  LegalQuerySummary,
  RelevanceLevel,
} from "@lcr/shared";

// 把 erf-server 的内部结果变成浏览器能看的样子：只保留相关程度、标题和原文，数字在这里全部去掉。

export const UNNAMED_CASE = "未命名案例";
export const LEVEL_WORDS: Record<RelevanceLevel, string> = { high: "高度相关", medium: "相关", low: "可参考" };
export const JUDGEMENT_CHARS = 120;
export const MAX_EXAMPLES = 10;


/** close=false 时案例库里没有相近案情，名次只是「最接近」，一律只标「可参考」。 */
/** 立场和强度的默认值：旧记录和没有打标的句子按「支持相似、强度未知」处理。 */
export function keyStance(item: { stance?: unknown; strength?: unknown }): { stance: "support" | "conflict"; strength: number | null } {
  const stance = item.stance === "conflict" ? "conflict" : "support";
  const strength = typeof item.strength === "number" && Number.isFinite(item.strength) ? Math.min(1, Math.max(0, item.strength)) : null;
  return { stance, strength };
}

export function toHits(candidates: ErfCandidate[], close = true): LegalHit[] {
  return candidates.map((candidate) => ({
    doc_id: candidate.doc_id,
    rank: candidate.rank,
    level: close ? candidate.level : "low",
    title: candidate.meta.ajName?.trim() || UNNAMED_CASE,
    judgement: (candidate.meta.pjjg ?? "").trim(),
    top_sentence: candidate.top_sentence ? { index: candidate.top_sentence.index, text: candidate.top_sentence.text } : null,
    ...(candidate.key_sentences?.length
      ? { key_sentences: candidate.key_sentences.map(({ start, end, text, aspect, ...rest }) => ({ start, end, text, aspect: aspect ?? null, ...keyStance(rest) })) }
      : {}),
  }));
}

/**
 * 只留下文字确实落在原文对应位置上的关键句（位置按 Unicode 码点给出），去重并按出现顺序排好。
 * utf16=true 时把位置换成 JS 字符串下标，浏览器直接 slice 即可。
 */
export function validatedKeySentences(text: string, items: readonly ErfKeySentence[] | undefined, utf16 = false): LegalKeySentence[] {
  if (!items?.length || !text) return [];
  const points = [...text];
  const offsets: number[] = [0];
  for (const ch of points) offsets.push(offsets[offsets.length - 1]! + ch.length);
  const seen = new Set<string>();
  const out: LegalKeySentence[] = [];
  for (const item of items) {
    const { start, end, text: quote, aspect } = item;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > points.length) continue;
    if (points.slice(start, end).join("") !== quote || seen.has(`${start}:${end}`)) continue;
    seen.add(`${start}:${end}`);
    out.push({ text: quote, start: utf16 ? offsets[start]! : start, end: utf16 ? offsets[end]! : end, aspect: aspect ?? null, ...keyStance(item) });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** 旧版检索服务没有句子级打标时，从 ERF 句级证据里取支持句，当作关键句。 */
export function evidenceKeySentences(evidence: LegalEvidenceResponse): ErfKeySentence[] {
  const byIndex = new Map(evidence.sentences.map((sentence) => [sentence.index, sentence]));
  return evidence.top_support
    .map((index) => byIndex.get(index))
    .filter((s): s is LegalEvidenceSentence => s !== undefined && s.char_span[1] > s.char_span[0])
    .map((s) => ({ start: s.char_span[0], end: s.char_span[1], text: s.text, aspect: null, stance: "support" as const, strength: null }));
}

/** 案例详情：裁判结果、案情（带关键句）、本院认为、文书全文；数据源没有的字段给空字符串，不编造。 */
export function toCaseDetail(input: { hit: LegalHit; caseDoc: LegalCaseDocument; evidence?: LegalEvidenceResponse | null }): LegalCaseDetail {
  const { hit, caseDoc, evidence } = input;
  const facts = caseDoc.ajjbqk ?? "";
  const source = hit.key_sentences?.length ? hit.key_sentences : evidence ? evidenceKeySentences(evidence) : [];
  return {
    doc_id: hit.doc_id,
    title: caseDoc.ajName?.trim() || hit.title,
    level: hit.level,
    judgement: caseDoc.pjjg ?? "",
    facts: caseDoc.ajjbqk ?? "",
    reasoning: caseDoc.cpfxgc ?? "",
    full_text: caseDoc.qw ?? "",
    key_sentences: validatedKeySentences(facts, source, true),
  };
}

// 从评测案情里挑最多 10 个当作输入框下面的示例：先挑首个罪名互不相同的，不够再按顺序补。
export function toExamples(queries: LegalQuerySummary[]): LegalExample[] {
  const seen = new Set<string>();
  const examples: LegalExample[] = [];
  const rest: LegalExample[] = [];
  for (const query of queries) {
    const crime = query.crime[0]?.trim();
    if (!crime) continue;
    const text = query.text;
    const length = [...text.trim()].length;
    if (length < 2 || length > 6000) continue;
    if (seen.has(crime)) rest.push({ title: crime, text });
    else {
      seen.add(crime);
      examples.push({ title: crime, text });
    }
  }
  return [...examples, ...rest].slice(0, MAX_EXAMPLES);
}
