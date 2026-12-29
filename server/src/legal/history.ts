import type { LegalHistoryItem, LegalHit, LegalKeySentence, LegalRetrieval, RetrievalSource } from "@lcr/shared";
import type { Database } from "../db.ts";
import { randomId } from "../auth/crypto.ts";
import { keyStance } from "./present.ts";

// 检索历史：每个用户最多留 200 条，只能读写自己的。命中的评测案情编号不入库。

export const HISTORY_LIST_LIMIT = 100;
export const HISTORY_KEEP = 200;
const TITLE_CHARS = 30;

interface SearchRow {
  id: string;
  text: string;
  crime: string;
  close: number;
  hits: string;
  source: string;
  created_at: number;
}

const SOURCES: readonly RetrievalSource[] = ["exact", "reused", "live", "history"];

function sourceOf(value: string): RetrievalSource {
  return (SOURCES as readonly string[]).includes(value) ? (value as RetrievalSource) : "history";
}

function topSentenceOf(value: unknown): LegalHit["top_sentence"] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const item = value as { index?: unknown; text?: unknown };
  return typeof item.index === "number" && Number.isInteger(item.index) && typeof item.text === "string"
    ? { index: item.index, text: item.text }
    : null;
}

/** 存库的命中；旧记录里关键句叫 demo_marks，结构是 {start, end, text, kind, reason}。 */
type StoredHit = LegalHit & { demo_marks?: unknown };

function keySentencesOf(value: unknown): LegalKeySentence[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): LegalKeySentence[] => {
    if (typeof item !== "object" || item === null) return [];
    const { start, end, text, aspect } = item as Record<string, unknown>;
    if (!Number.isInteger(start) || !Number.isInteger(end) || typeof text !== "string") return [];
    const { stance, strength } = keyStance(item as Record<string, unknown>);
    return [{ start: start as number, end: end as number, text, aspect: typeof aspect === "string" ? aspect : null, stance, strength }];
  });
}

function toRetrieval(row: SearchRow): LegalRetrieval {
  return {
    id: row.id,
    text: row.text,
    crime: JSON.parse(row.crime) as string[],
    close: row.close === 1,
    created_at: row.created_at,
    source: sourceOf(row.source),
    hits: (JSON.parse(row.hits) as StoredHit[]).map(({ doc_id, rank, level, title, judgement, top_sentence, key_sentences, demo_marks }) => {
      const keys = keySentencesOf(key_sentences ?? demo_marks);
      return { doc_id, rank, level, title, judgement, top_sentence: topSentenceOf(top_sentence), ...(keys.length ? { key_sentences: keys } : {}) };
    }),
  };
}

export function titleOf(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, TITLE_CHARS);
}

export function createSearch(
  db: Database,
  userId: string,
  input: { text: string; crime: string[]; close: boolean; hits: LegalHit[]; source?: RetrievalSource; now?: number },
): LegalRetrieval {
  const id = randomId("ls");
  const createdAt = input.now ?? Date.now();
  const source = input.source ?? "live";
  db.prepare("INSERT INTO legal_searches (id, user_id, text, crime, close, hits, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    id,
    userId,
    input.text,
    JSON.stringify(input.crime),
    input.close ? 1 : 0,
    JSON.stringify(input.hits),
    source,
    createdAt,
  );
  db.prepare(
    `DELETE FROM legal_searches WHERE user_id = ? AND id NOT IN (
       SELECT id FROM legal_searches WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
     )`,
  ).run(userId, userId, HISTORY_KEEP);
  return { id, text: input.text, crime: input.crime, close: input.close, created_at: createdAt, source, hits: input.hits };
}

export function listSearches(db: Database, userId: string): LegalHistoryItem[] {
  const rows = db
    .prepare("SELECT id, text, crime, created_at FROM legal_searches WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(userId, HISTORY_LIST_LIMIT) as unknown as Pick<SearchRow, "id" | "text" | "crime" | "created_at">[];
  return rows.map((row) => ({ id: row.id, title: titleOf(row.text), crime: JSON.parse(row.crime) as string[], created_at: row.created_at }));
}

export function getSearch(db: Database, userId: string, id: string): LegalRetrieval | null {
  const row = db.prepare("SELECT id, text, crime, close, hits, source, created_at FROM legal_searches WHERE id = ? AND user_id = ?").get(id, userId) as
    | SearchRow
    | undefined;
  return row ? toRetrieval(row) : null;
}

export function deleteSearch(db: Database, userId: string, id: string): boolean {
  const result = db.prepare("DELETE FROM legal_searches WHERE id = ? AND user_id = ?").run(id, userId);
  return Number(result.changes) > 0;
}
