import type { LegalChatContext, LegalRetrieval, RelevanceLevel } from "@lcr/shared";

// 从检索结果进入对话时带过去的上下文：关联的检索、选中的案例、最相关的几个案例。
// 案情原文只用来在卡片里显示，发给服务端的是检索编号和案例编号，服务端按用户权限回读原文。

export interface AskCase {
  docId: string;
  rank: number;
  title: string;
  level: RelevanceLevel;
}

export interface AskContext {
  /** 每次进入对话换一个，用来区分不同的上下文卡片。 */
  id: string;
  historyId: string;
  /** 从某个案例发起时，那个案例的编号。 */
  docId: string | null;
  /** 案情原文，一字不改。 */
  queryText: string;
  /** 是否有相近案情；没有时不显示相关程度。 */
  close: boolean;
  cases: AskCase[];
}

export const ASK_CASES_MAX = 3;

export function buildAskContext(
  retrieval: Pick<LegalRetrieval, "id" | "text" | "close" | "hits">,
  focusDocId: string | null = null,
  id = String(Date.now()),
): AskContext {
  const top = retrieval.hits.slice(0, ASK_CASES_MAX);
  const focus = focusDocId === null ? undefined : retrieval.hits.find((hit) => hit.doc_id === focusDocId);
  if (focus && !top.includes(focus)) top[top.length - 1] = focus;
  return {
    id,
    historyId: retrieval.id,
    docId: focus ? focus.doc_id : null,
    queryText: retrieval.text,
    close: retrieval.close,
    cases: top.map((hit) => ({ docId: hit.doc_id, rank: hit.rank, title: hit.title, level: hit.level })),
  };
}

/** 发给服务端的上下文：只有两个编号。 */
export function legalContextOf(context: Pick<AskContext, "historyId" | "docId">): LegalChatContext {
  return context.docId ? { history_id: context.historyId, doc_id: context.docId } : { history_id: context.historyId };
}
