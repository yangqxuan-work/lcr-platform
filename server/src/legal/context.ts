import type { LegalChatContext } from "@lcr/shared";
import type { Database } from "../db.ts";
import { AuthFailure } from "../auth/routes.ts";
import type { LegalHit, LegalSessionCases, RetrievalSource } from "@lcr/shared";
import { createSearch, getSearch } from "./history.ts";
import type { LegalSessionState } from "./tools.ts";

// 对话和检索的关联：一个对话绑定一次检索（和可选的案例）。
// 绑定只存检索编号和案例编号，案情和案例原文每次由服务端按当前用户的权限回读，不进提示词。

const ID_PATTERN = /^[A-Za-z0-9_.\-]{1,128}$/;

/** 把请求里的 legal_context 校验成 LegalChatContext；格式不对抛 400。 */
export function parseLegalContext(raw: unknown): LegalChatContext {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new AuthFailure(400, "bad_request");
  const { history_id: historyId, doc_id: docId, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw new AuthFailure(400, "bad_request");
  if (typeof historyId !== "string" || !ID_PATTERN.test(historyId)) throw new AuthFailure(400, "bad_request");
  if (docId !== undefined && (typeof docId !== "string" || !ID_PATTERN.test(docId))) throw new AuthFailure(400, "bad_request");
  return { history_id: historyId, ...(docId !== undefined ? { doc_id: docId } : {}) };
}

/** 只认当前用户自己的检索记录和其中的案例；别人的和不存在的一样当作找不到。 */
export function bindLegalContext(
  db: Database,
  userId: string,
  sessionId: string,
  state: LegalSessionState,
  context: LegalChatContext,
  extra?: { accepted: false },
  now = Date.now(),
): void {
  const search = getSearch(db, userId, context.history_id);
  if (!search) throw new AuthFailure(404, "legal_history_not_found", undefined, extra);
  if (context.doc_id !== undefined && !search.hits.some((hit) => hit.doc_id === context.doc_id)) {
    throw new AuthFailure(404, "legal_case_not_found", undefined, extra);
  }
  state.bind(search, context.doc_id);
  db.prepare(
    `INSERT INTO legal_session_context (session_id, user_id, history_id, doc_id, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET user_id = excluded.user_id, history_id = excluded.history_id, doc_id = excluded.doc_id, updated_at = excluded.updated_at`,
  ).run(sessionId, userId, context.history_id, state.selectedDoc, now);
}

/** 会话重新打开时恢复绑定；检索记录已被删除的话清掉这条绑定。 */
export function restoreLegalContext(db: Database, userId: string, sessionId: string, state: LegalSessionState): boolean {
  const row = db.prepare("SELECT history_id, doc_id FROM legal_session_context WHERE session_id = ? AND user_id = ?").get(sessionId, userId) as
    | { history_id: string; doc_id: string | null }
    | undefined;
  if (!row) return false;
  const search = getSearch(db, userId, row.history_id);
  if (!search) {
    clearLegalContext(db, sessionId);
    return false;
  }
  state.bind(search, row.doc_id ?? undefined);
  return true;
}

/** 对话里自己检索的结果也存进检索历史，并绑定到会话：之后对话里的案例名可以点开。返回检索编号。 */
export function recordSessionSearch(
  db: Database,
  userId: string,
  sessionId: string,
  input: { text: string; crime: string[]; close: boolean; hits: LegalHit[]; source: RetrievalSource },
  now = Date.now(),
): string {
  const search = createSearch(db, userId, { ...input, now });
  db.prepare(
    `INSERT INTO legal_session_context (session_id, user_id, history_id, doc_id, updated_at) VALUES (?, ?, ?, NULL, ?)
     ON CONFLICT(session_id) DO UPDATE SET user_id = excluded.user_id, history_id = excluded.history_id, doc_id = NULL, updated_at = excluded.updated_at`,
  ).run(sessionId, userId, search.id, now);
  return search.id;
}

/** 会话关联的候选案例（只给自己的会话）：对话里的案例名据此变成可点开的链接。 */
export function sessionCases(db: Database, userId: string, sessionId: string): LegalSessionCases {
  const row = db.prepare("SELECT history_id FROM legal_session_context WHERE session_id = ? AND user_id = ?").get(sessionId, userId) as
    | { history_id: string }
    | undefined;
  const search = row ? getSearch(db, userId, row.history_id) : null;
  if (!search) return { history_id: null, cases: [] };
  return {
    history_id: search.id,
    cases: search.hits.map(({ doc_id, rank, level, title }) => ({ doc_id, rank, level: search.close ? level : "low", title })),
  };
}

export function clearLegalContext(db: Database, sessionId: string): void {
  db.prepare("DELETE FROM legal_session_context WHERE session_id = ?").run(sessionId);
}
