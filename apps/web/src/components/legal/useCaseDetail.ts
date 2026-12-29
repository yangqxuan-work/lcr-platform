import { useCallback, useEffect, useState } from "react";
import type { LegalCaseDetail } from "@lcr/shared";
import { isServiceUnavailable, legalApi, legalErrorMessage } from "../../lib/legal-api.ts";

export type CaseDetailState =
  | { status: "loading" }
  | { status: "ready"; detail: LegalCaseDetail }
  | { status: "error"; message: string; retryable: boolean };

const CACHE_LIMIT = 40;
const cache = new Map<string, LegalCaseDetail>();

function remember(key: string, detail: LegalCaseDetail): void {
  cache.delete(key);
  cache.set(key, detail);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 点开一个案例才去取详情；同一次检索里同一个案例只取一次。 */
export function useCaseDetail(historyId: string, docId: string): { state: CaseDetailState; retry: () => void } {
  const key = `${historyId}:${docId}`;
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<{ key: string; message: string; retryable: boolean } | null>(null);
  const [, setLoaded] = useState(0);

  useEffect(() => {
    if (cache.has(key)) return;
    setFailure((current) => (current && current.key === key ? null : current));
    let cancelled = false;
    legalApi.caseDetail(historyId, docId).then(
      (detail) => {
        remember(key, detail);
        if (!cancelled) setLoaded((n) => n + 1);
      },
      (error: unknown) => {
        if (!cancelled) setFailure({ key, message: legalErrorMessage(error), retryable: isServiceUnavailable(error) });
      },
    );
    return () => { cancelled = true; };
  }, [key, historyId, docId, attempt]);

  const retry = useCallback(() => {
    setFailure(null);
    setAttempt((n) => n + 1);
  }, []);

  const cached = cache.get(key);
  let state: CaseDetailState;
  if (cached) state = { status: "ready", detail: cached };
  else if (failure && failure.key === key) state = { status: "error", message: failure.message, retryable: failure.retryable };
  else state = { status: "loading" };
  return { state, retry };
}
