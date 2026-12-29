import type { LegalStatute } from "@lcr/shared";
import type { PkulawArticle, PkulawClient } from "./client.ts";

// 把北大法宝返回的法条整理成浏览器和大模型能用的样子。

export const MAX_STATUTES = 6;
export const QUERY_CASE_CHARS = 300;

// 只给有约束力的条文：法律、司法解释、行政法规；部门通知、工作文件、典型案例通告不算。
const KIND_ORDER = ["法律", "司法解释", "行政法规"];

function kindRank(kind: string): number {
  const kinds = kind.split("、");
  const index = KIND_ORDER.findIndex((name) => kinds.includes(name));
  return index < 0 ? KIND_ORDER.length : index;
}

/** 只留现行有效的条文；修正案是修改决定本身，不是现在适用的条文，也去掉。 */
export function toStatutes(articles: PkulawArticle[]): LegalStatute[] {
  const seen = new Set<string>();
  const kept: PkulawArticle[] = [];
  for (const article of articles) {
    if (article.status !== "现行有效") continue;
    if (kindRank(article.kind) >= KIND_ORDER.length) continue;
    if (article.law.includes("修正案") || /关于修改.*的决定/.test(article.law)) continue;
    if (seen.has(article.id)) continue;
    seen.add(article.id);
    kept.push(article);
  }
  return kept
    .map((article, index) => ({ article, index }))
    .sort((a, b) => kindRank(a.article.kind) - kindRank(b.article.kind) || a.index - b.index)
    .slice(0, MAX_STATUTES)
    .map(({ article: { status: _status, ...statute } }) => statute);
}

/** 检索用的查询：案情足够相近时先放首个罪名，再放案情前 300 字。 */
export function statuteQuery(input: { text: string; crime: string[]; close: boolean }): string {
  const head = input.close ? input.crime[0]?.trim() ?? "" : "";
  return `${head} ${input.text.trim().slice(0, QUERY_CASE_CHARS)}`.trim();
}

/** 有相近罪名时先单独查罪名（拿到该罪的定罪量刑条文），再查案情，罪名结果排在前面。 */
export async function findStatutes(
  client: Pick<PkulawClient, "searchArticles">,
  input: { text: string; crime: string[]; close: boolean },
): Promise<LegalStatute[]> {
  const head = input.close ? input.crime[0]?.trim() ?? "" : "";
  const lists: PkulawArticle[][] = [];
  if (head) lists.push(await client.searchArticles(head, 6));
  lists.push(await client.searchArticles(statuteQuery(input), 10));
  return toStatutes(lists.flat());
}
