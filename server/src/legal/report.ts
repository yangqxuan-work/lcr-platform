import type { LegalStatute, RelevanceLevel } from "@lcr/shared";
import { LEVEL_WORDS, UNNAMED_CASE } from "./present.ts";
import { ASPECTS, type CaseComparison, type ComparisonPoint, type ComparisonSubmission } from "./verify.ts";

// 类案对比的两种成品，都只用通过核验的内容生成，不经过模型，结构固定：
// - renderAnswer：对话里的回答（Markdown），案例名是可点开的链接；
// - renderReport：可保存、可转发的检索报告（HTML）。
// 都只写相关程度，不写分数和检索细节。

export interface ReportDocMeta {
  doc_id: string;
  ajName?: string;
  pjjg?: string;
  rank?: number;
  level?: RelevanceLevel;
}

export interface ReportInput {
  title: string;
  generatedAt: Date;
  queryText: string | null;
  submission: ComparisonSubmission;
  docs: ReadonlyMap<string, ReportDocMeta>;
  /** 通过北大法宝核验的法条；没有就不写这一节。 */
  statutes?: readonly LegalStatute[];
}

const SIMILARITY_WORDS: Record<CaseComparison["similarity"], string> = { 高: "参考价值高", 中: "部分可参考", 低: "参考价值有限" };
const ORDINALS = ["一", "二", "三", "四", "五", "六", "七", "八"];

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function titleOf(docs: ReadonlyMap<string, ReportDocMeta>, docId: string): string {
  return docs.get(docId)?.ajName?.trim() || UNNAMED_CASE;
}

/** 对比点按事实类别排序（同类别保持提交顺序），没有类别的放最后。 */
function byAspect(points: readonly ComparisonPoint[]): ComparisonPoint[] {
  const rank = (p: ComparisonPoint) => {
    const i = p.aspect ? (ASPECTS as readonly string[]).indexOf(p.aspect) : -1;
    return i < 0 ? ASPECTS.length : i;
  };
  return points.map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i).map(({ p }) => p);
}

/** 按核验后的提交，从高到低排列：相似程度优先，其次检索名次。 */
function ordered(input: { submission: ComparisonSubmission; docs: ReadonlyMap<string, ReportDocMeta> }): CaseComparison[] {
  const tier = { 高: 0, 中: 1, 低: 2 } as const;
  return [...input.submission.comparisons].sort(
    (a, b) => tier[a.similarity] - tier[b.similarity] || (input.docs.get(a.doc_id)?.rank ?? 99) - (input.docs.get(b.doc_id)?.rank ?? 99),
  );
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function mdQuote(text: string): string {
  return `「${oneLine(text).replace(/[[\]|]/g, (c) => `\\${c}`)}」`;
}

function mdPoint(point: ComparisonPoint): string {
  const head = point.aspect ? `**${point.aspect}**：` : "";
  const query = point.query_quote ? `；我的案情：${mdQuote(point.query_quote)}` : "";
  return `- ${head}${oneLine(point.claim)}\n  > 该案：${mdQuote(point.case_quote)}${query}`;
}

/** 对话里的回答：结论 → 总览表 → 逐案（裁判结果、相同、差异、可参考之处）→ 还需查清的事实。 */
export function renderAnswer(input: { submission: ComparisonSubmission; docs: ReadonlyMap<string, ReportDocMeta> }): string {
  const { submission, docs } = input;
  const cases = ordered(input);
  const link = (docId: string) => `[《${titleOf(docs, docId)}》](#case-${docId})`;
  const out: string[] = [`**结论**：${oneLine(submission.summary)}`, ""];

  if (cases.length > 1) {
    out.push("| 案例 | 参考价值 | 裁判结果 | 可参考之处 |", "| --- | --- | --- | --- |");
    for (const c of cases) {
      const judge = c.judgement ? oneLine(c.judgement.claim) : "文书未载明";
      out.push(`| ${link(c.doc_id)} | ${SIMILARITY_WORDS[c.similarity]} | ${judge.replace(/\|/g, "\\|")} | ${oneLine(c.reference ?? "").replace(/\|/g, "\\|")} |`);
    }
    out.push("");
  }

  cases.forEach((c, index) => {
    const meta = docs.get(c.doc_id);
    const level = meta?.level ? ` · 检索${LEVEL_WORDS[meta.level]}` : "";
    out.push(`### ${cases.length > 1 ? `${ORDINALS[index] ?? index + 1}、` : ""}${link(c.doc_id)}`, `*${SIMILARITY_WORDS[c.similarity]}${level}*`, "");
    if (c.judgement) out.push(`**裁判结果**：${oneLine(c.judgement.claim)}`, `> ${mdQuote(c.judgement.case_quote)}`, "");
    if (c.similar.length) out.push("**关键相同点**", ...byAspect(c.similar).map(mdPoint), "");
    if (c.different.length) out.push("**关键差异**", ...byAspect(c.different).map(mdPoint), "");
    if (c.reference) out.push(`**可参考之处**：${oneLine(c.reference)}`, "");
    if (c.caveat) out.push(`**材料缺口**：${oneLine(c.caveat)}`, "");
  });

  const follow = (submission.follow_ups ?? []).map(oneLine).filter(Boolean);
  if (follow.length) out.push("**我的案情还需查清**", ...follow.map((item) => `- ${item}`), "");
  return out.join("\n").trim();
}

function htmlPoints(label: string, items: readonly ComparisonPoint[]): string {
  if (!items.length) return "";
  const rows = byAspect(items)
    .map(
      (point) =>
        `<tr><td class="aspect">${escapeHtml(point.aspect ?? "其他")}</td><td><div class="claim">${escapeHtml(point.claim)}</div>` +
        `<div class="quote"><span>该案原文</span>${escapeHtml(point.case_quote)}</div>` +
        (point.query_quote ? `<div class="quote q"><span>我的案情</span>${escapeHtml(point.query_quote)}</div>` : "") +
        `</td></tr>`,
    )
    .join("");
  return `<h4>${label}</h4><table class="points">${rows}</table>`;
}

function statuteSection(statutes: readonly LegalStatute[] | undefined, no: number): string {
  if (!statutes?.length) return "";
  const rows = statutes
    .map((statute) => {
      const link = statute.url.startsWith("https://www.pkulaw.com/") ? ` <a href="${escapeHtml(statute.url)}" rel="noopener noreferrer">北大法宝原文</a>` : "";
      return `<li><div class="claim">《${escapeHtml(statute.law)}》${escapeHtml(statute.article)}${link}</div><div class="quote">${escapeHtml(statute.text)}</div></li>`;
    })
    .join("");
  return `<section><h2>${no}. 法条查证（北大法宝）</h2><p class="meta">以下条文是用户明确询问后，经北大法宝检索并核验为现行有效的条文，原文和链接均来自北大法宝。</p><ul class="plain">${rows}</ul></section>`;
}

export function renderReport(input: ReportInput): string {
  const cases = ordered(input);
  const stamp = input.generatedAt.toISOString().replace("T", " ").slice(0, 16);
  const overview = cases
    .map((c, i) => {
      const meta = input.docs.get(c.doc_id);
      return (
        `<tr><td>${i + 1}</td><td>《${escapeHtml(titleOf(input.docs, c.doc_id))}》</td>` +
        `<td><span class="tag t-${c.similarity}">${SIMILARITY_WORDS[c.similarity]}</span>${meta?.level ? `<div class="meta">检索${LEVEL_WORDS[meta.level]}</div>` : ""}</td>` +
        `<td>${c.judgement ? escapeHtml(c.judgement.claim) : "文书未载明"}</td><td>${escapeHtml(c.reference ?? "")}</td></tr>`
      );
    })
    .join("");
  const detail = cases
    .map((c, i) => {
      const judgement = c.judgement
        ? `<h4>裁判结果</h4><p class="claim">${escapeHtml(c.judgement.claim)}</p><div class="quote"><span>判决原文</span>${escapeHtml(c.judgement.case_quote)}</div>`
        : `<h4>裁判结果</h4><p class="meta">文书未载明</p>`;
      return (
        `<article class="case"><h3>3.${i + 1} 《${escapeHtml(titleOf(input.docs, c.doc_id))}》 <span class="tag t-${c.similarity}">${SIMILARITY_WORDS[c.similarity]}</span></h3>` +
        judgement +
        htmlPoints("关键相同点", c.similar) +
        htmlPoints("关键差异", c.different) +
        (c.reference ? `<h4>可参考之处</h4><p>${escapeHtml(c.reference)}</p>` : "") +
        (c.caveat ? `<p class="caveat">材料缺口：${escapeHtml(c.caveat)}</p>` : "") +
        `</article>`
      );
    })
    .join("");
  const follow = (input.submission.follow_ups ?? []).filter((s) => s.trim());
  const followSection = follow.length
    ? `<section><h2>4. 待检案情还需查清的事实</h2><p class="meta">以下事实会改变上述案例的参考价值，建议补充核实。</p><ol>${follow.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ol></section>`
    : "";
  const statuteNo = follow.length ? 5 : 4;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(input.title)}</title><style>
body{font:15px/1.75 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;max-width:920px;margin:32px auto;padding:0 20px;color:#1f2328}
h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:28px 0 10px;padding-bottom:6px;border-bottom:2px solid #1f2328}
h3{font-size:16px;margin:0 0 8px}h4{margin:16px 0 6px;font-size:14px;color:#57606a}
section,article{margin:12px 0}article.case{border:1px solid #d0d7de;border-radius:8px;padding:14px 18px;margin:14px 0}
.meta{color:#57606a;font-size:13px;margin:2px 0}.claim{font-weight:600;margin:0}
.lead{font-size:16px;background:#f6f8fa;border-left:4px solid #0969da;padding:10px 14px;border-radius:0 6px 6px 0}
.tag{font-size:12px;border-radius:10px;padding:1px 8px;margin-left:4px;white-space:nowrap;font-weight:500}
.t-高{background:#dafbe1;color:#1a7f37}.t-中{background:#ddf4ff;color:#0969da}.t-低{background:#eaeef2;color:#57606a}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;text-align:left}th{background:#f6f8fa}
table.points td{border-width:0 0 1px}table.points td.aspect{width:84px;color:#0969da;font-weight:600;white-space:nowrap}
.quote{margin:4px 0;padding:3px 10px;border-left:3px solid #d0d7de;color:#3d444d;background:#f6f8fa;font-size:14px}
.quote span{display:inline-block;margin-right:8px;color:#57606a;font-size:12px}.quote.q{border-left-color:#bf8700}
blockquote{margin:4px 0;padding:6px 12px;border-left:3px solid #bf8700;background:#fff8c5;white-space:pre-wrap}
.caveat{color:#9a6700;font-size:14px}ul.plain{padding-left:18px}
.note{font-size:12px;color:#57606a;border-top:1px solid #d0d7de;margin-top:28px;padding-top:10px}
@media print{body{margin:0}article.case{break-inside:avoid}}
</style></head><body>
<h1>${escapeHtml(input.title)}</h1>
<p class="meta">刑事类案检索 · 生成时间 ${stamp} · 对比案例 ${cases.length} 个</p>
<section><h2>1. 检索结论</h2><p class="lead">${escapeHtml(input.submission.summary)}</p>
${input.queryText ? `<h4>待检案情</h4><blockquote>${escapeHtml(input.queryText)}</blockquote>` : ""}</section>
<section><h2>2. 案例总览</h2><table><tr><th>#</th><th>案例</th><th>参考价值</th><th>裁判结果</th><th>可参考之处</th></tr>${overview}</table></section>
<section><h2>3. 逐案对比</h2>${detail}</section>
${followSection}
${statuteSection(input.statutes, statuteNo)}
<p class="note">每条对比都附有判决原文引文，并已逐字核验：引文出自对应案例、数字与引文一致、不含断言式结论。</p>
</body></html>`;
}
