import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { LegalRetrieval } from "@lcr/shared";
import { askAgent } from "../../lib/lcr-api.ts";
import { buildAskContext } from "../../lib/ask-context.ts";
import { PROMPT_COMPARE_ONE, PROMPT_COMPARE_TOP, PROMPT_SEARCH } from "../../lib/legal-prompts.ts";
import { useFresh } from "../../hooks/useStage.ts";
import { CandidateList } from "./CandidateList.tsx";
import { CaseDetail } from "./CaseDetail.tsx";
import { LEVEL_LABEL } from "./format.ts";

interface Props {
  retrieval: LegalRetrieval;
  onNew: () => void;
}

/** 检索结果：上方是用户的案情原文，下方左边候选案例、右边选中的案例（窄屏是列表进入详情）。 */
export function LegalResult({ retrieval, onNew }: Props) {
  const { hits, close } = retrieval;
  const fresh = useFresh(1400);
  const [queryOpen, setQueryOpen] = useState(false);
  const longQuery = retrieval.text.length > 140;
  const counts = (["high", "medium", "low"] as const).map((level) => ({ level, n: hits.filter((hit) => hit.level === level).length })).filter((c) => c.n > 0);
  const [selectedId, setSelectedId] = useState<string | null>(hits[0]?.doc_id ?? null);
  const [narrowView, setNarrowView] = useState<"list" | "detail">("list");
  const listRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const focusAfter = useRef<"list" | "detail" | null>(null);
  const listScroll = useRef(0);

  const askAbout = (question: string, focusDocId: string | null = null) => askAgent(question, buildAskContext(retrieval, focusDocId));

  // 窄屏下列表和详情互相隐藏：回到列表时恢复滚动位置（隐藏过的元素会丢掉 scrollTop），并把焦点带回选中项。
  useLayoutEffect(() => {
    if (narrowView === "list" && listRef.current) listRef.current.scrollTop = listScroll.current;
  }, [narrowView]);
  useEffect(() => {
    const target = focusAfter.current;
    focusAfter.current = null;
    if (target === "detail" && listRef.current?.offsetParent === null) {
      detailRef.current?.querySelector<HTMLElement>(".lg-detail-title")?.focus();
    } else if (target === "list" && detailRef.current?.offsetParent === null) {
      listRef.current?.querySelector<HTMLElement>("[aria-current='true']")?.focus({ preventScroll: true });
    }
  }, [narrowView, selectedId]);

  const select = (docId: string) => {
    listScroll.current = listRef.current?.scrollTop ?? 0;
    focusAfter.current = "detail";
    setSelectedId(docId);
    setNarrowView("detail");
  };
  const back = () => {
    focusAfter.current = "list";
    setNarrowView("list");
  };

  const hit = hits.find((item) => item.doc_id === selectedId) ?? null;

  return (
    <div className="lg-result" data-reveal={fresh || undefined}>
      <header className="lg-qhead">
        <div className="lg-qhead-main">
          <div className="lg-qlabel">
            <h2 className="lg-col-title">我的案情</h2>
            {close && retrieval.crime.length > 0 && (
              <span className="lg-crimes" aria-label="相近罪名">
                {retrieval.crime.map((crime) => <span key={crime} className="lg-chip">{crime}</span>)}
              </span>
            )}
          </div>
          <div className="lg-qtext" data-clamped={(longQuery && !queryOpen) || undefined}>{retrieval.text}</div>
          {longQuery && (
            <button type="button" className="lg-link" onClick={() => setQueryOpen((v) => !v)}>{queryOpen ? "收起" : "展开全部案情"}</button>
          )}
        </div>
        <div className="lg-qhead-actions">
          <button type="button" className="lg-btn" onClick={onNew}>新检索</button>
          <button type="button" className="lg-btn lg-btn-primary" onClick={() => askAbout(hits.length === 0 ? PROMPT_SEARCH : PROMPT_COMPARE_TOP)}>让智能体分析</button>
        </div>
      </header>
      {!close && (
        <p className="lg-callout" role="note">没有找到与这段案情足够相近的刑事案例，以下仅是最接近的参考。补充罪名、行为方式、数额或后果后再检索，结果会更准。</p>
      )}
      <div className="lg-gridwrap">
        <div className="lg-grid" data-view={narrowView}>
          <section ref={listRef} className="lg-list-col" aria-labelledby="lg-list-title">
            <div className="lg-list-head">
              <h2 id="lg-list-title" className="lg-col-title">相近案例 {hits.length} 个</h2>
              {close && counts.length > 0 && (
                <span className="lg-hint">{counts.map((c) => `${LEVEL_LABEL[c.level]} ${c.n}`).join(" · ")}</span>
              )}
            </div>
            <CandidateList hits={hits} selectedId={selectedId} showLevel={close} onSelect={select} />
          </section>
          <section ref={detailRef} className="lg-detail-col" aria-label="案例详情">
            {hit ? (
              <CaseDetail
                key={hit.doc_id}
                historyId={retrieval.id}
                hit={hit}
                showLevel={close}
                onAsk={() => askAbout(PROMPT_COMPARE_ONE, hit.doc_id)}
                onBack={back}
              />
            ) : (
              <p className="lg-state">没有可以查看的案例。</p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
