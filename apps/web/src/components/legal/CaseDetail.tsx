import { useRef, useState, type ReactNode } from "react";
import type { LegalCaseDetail, LegalHit, LegalKeySentence } from "@lcr/shared";
import { useFresh } from "../../hooks/useStage.ts";
import { legalApi } from "../../lib/legal-api.ts";
import { LevelBadge } from "./LevelBadge.tsx";
import { MISSING_TEXT, groupByAspect, isBlank } from "./format.ts";
import { useCaseDetail } from "./useCaseDetail.ts";

interface Props {
  historyId: string;
  hit: LegalHit;
  showLevel: boolean;
  /** 不传时不显示「让智能体对比此案」（对话里打开的案例本来就在对话中）。 */
  onAsk?: () => void;
  /** 窄屏下返回列表；不传时不显示。 */
  onBack?: () => void;
}

function Skeleton() {
  return (
    <div className="lg-skel" role="status" aria-busy="true">
      <span className="lg-sr">正在加载案例…</span>
      <div className="lg-skel-line" />
      <div className="lg-skel-line" />
      <div className="lg-skel-line" />
      <div className="lg-skel-block" />
      <div className="lg-skel-block" />
    </div>
  );
}

/** 可折叠的一节。默认收起时只显示标题和一行说明。 */
function Fold({ title, hint, open, onToggle, children }: { title: string; hint?: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <section className="lg-block lg-fold" data-open={open || undefined}>
      <button type="button" className="lg-fold-head" aria-expanded={open} onClick={onToggle}>
        <span className="lg-fold-chevron" aria-hidden="true">›</span>
        <span className="lg-block-title">{title}</span>
        {hint && !open && <span className="lg-fold-hint">{hint}</span>}
      </button>
      {open && <div className="lg-fold-body">{children}</div>}
    </section>
  );
}

/** 案情全文，关键句高亮；每句高亮带 id，关键事实列表可以跳过来。 */
function MarkedFacts({ facts, keys, idOf, active }: { facts: string; keys: LegalKeySentence[]; idOf: (i: number) => string; active: number | null }) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  keys.forEach((key, index) => {
    if (key.start < cursor || key.end > facts.length) return;
    if (key.start > cursor) parts.push(<span key={`t${cursor}`}>{facts.slice(cursor, key.start)}</span>);
    parts.push(
      <mark key={`m${index}`} id={idOf(index)} className="lg-fact-mark" data-stance={key.stance} data-active={active === index || undefined} title={key.aspect ?? undefined}>
        {facts.slice(key.start, key.end)}
      </mark>,
    );
    cursor = key.end;
  });
  if (cursor < facts.length) parts.push(<span key={`t${cursor}`}>{facts.slice(cursor)}</span>);
  return <div className="lg-prose">{parts}</div>;
}

function DetailBody({ detail, docId }: { detail: LegalCaseDetail; docId: string }) {
  const fresh = useFresh(800);
  const keys = detail.key_sentences;
  const [factsOpen, setFactsOpen] = useState(keys.length === 0);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [fullOpen, setFullOpen] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const scope = useRef<HTMLDivElement>(null);
  const idOf = (index: number) => `lg-key-${docId}-${index}`;

  const jump = (index: number) => {
    setActive(index);
    setFactsOpen(true);
    window.requestAnimationFrame(() => {
      scope.current?.querySelector<HTMLElement>(`#${CSS.escape(idOf(index))}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  };

  const indexed = keys.map((key, index) => ({ ...key, index }));
  return (
    <div ref={scope} className="lg-blocks" data-reveal={fresh || undefined}>
      <section className="lg-block">
        <h3 className="lg-block-title">裁判结果</h3>
        {isBlank(detail.judgement) ? <p className="lg-block-missing">{MISSING_TEXT}</p> : <div className="lg-prose lg-judgement">{detail.judgement}</div>}
      </section>

      <section className="lg-block">
        <h3 className="lg-block-title">关键事实{keys.length > 0 && <span className="lg-block-count">{keys.length} 句</span>}</h3>
        {keys.length === 0 ? (
          <p className="lg-block-missing">这个案例没有标出关键事实，请阅读下方案情全文。</p>
        ) : (
          <div className="lg-keys">
            {groupByAspect(indexed).map((group) => (
              <div key={group.aspect} className="lg-key-group">
                <div className="lg-key-aspect">{group.aspect}</div>
                <ul className="lg-key-list">
                  {group.items.map((item) => (
                    <li key={item.index}>
                      <button type="button" className="lg-key-item" data-active={active === item.index || undefined} onClick={() => jump(item.index)} title="在案情全文中定位">
                        {item.strength !== null && <span className="lg-key-meter" aria-hidden="true"><span style={{ width: `${Math.round(item.strength * 100)}%` }} /></span>}
                        <span className="lg-key-stance" data-stance={item.stance}>{item.stance === "conflict" ? "差异" : "相似"}</span>
                        {item.text}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>

      {!isBlank(detail.facts) && (
        <Fold title="案情全文" hint={keys.length ? "关键事实已高亮，点上方句子可直接定位" : undefined} open={factsOpen} onToggle={() => setFactsOpen((v) => !v)}>
          <MarkedFacts facts={detail.facts} keys={keys} idOf={idOf} active={active} />
        </Fold>
      )}
      {!isBlank(detail.reasoning) && (
        <Fold title="本院认为" open={reasoningOpen} onToggle={() => setReasoningOpen((v) => !v)}>
          <div className="lg-prose">{detail.reasoning}</div>
        </Fold>
      )}
      {!isBlank(detail.full_text) && (
        <Fold title="判决书全文" open={fullOpen} onToggle={() => setFullOpen((v) => !v)}>
          <div className="lg-prose">{detail.full_text}</div>
        </Fold>
      )}
    </div>
  );
}

function Feedback({ historyId, docId }: { historyId: string; docId: string }) {
  const [sent, setSent] = useState<"useful" | "useless" | null>(null);
  const send = (kind: "useful" | "useless") => {
    setSent(kind);
    legalApi.feedback({ history_id: historyId, doc_id: docId, kind }).catch(() => setSent(null));
  };
  if (sent) return <span className="lg-hint">已记录，谢谢反馈</span>;
  return (
    <span className="lg-row lg-feedback" role="group" aria-label="这个案例对你有帮助吗">
      <span className="lg-hint">有参考价值吗？</span>
      <button type="button" className="lg-btn lg-btn-chip" onClick={() => send("useful")}>有用</button>
      <button type="button" className="lg-btn lg-btn-chip" onClick={() => send("useless")}>没用</button>
    </span>
  );
}

export function CaseDetail({ historyId, hit, showLevel, onAsk, onBack }: Props) {
  const { state, retry } = useCaseDetail(historyId, hit.doc_id);
  return (
    <article className="lg-detail" aria-label={`第 ${hit.rank} 个案例：${hit.title}`}>
      {onBack && (
        <div className="lg-back">
          <button type="button" className="lg-btn lg-btn-ghost" onClick={onBack}>← 返回列表</button>
        </div>
      )}
      <header className="lg-detail-bar">
        <div className="lg-detail-head">
          <span className="lg-detail-rank">第 {hit.rank} 个案例</span>
          {showLevel && <LevelBadge level={hit.level} />}
          <h2 className="lg-detail-title" tabIndex={-1}>{hit.title}</h2>
        </div>
      </header>
      <div className="lg-detail-scroll">
        <div aria-live="polite">
          {state.status === "loading" && <Skeleton />}
          {state.status === "error" && (
            <div className="lg-state lg-state-error" role="alert">
              <p>{state.message}</p>
              <button type="button" className="lg-btn lg-btn-secondary" onClick={retry}>重试</button>
            </div>
          )}
        </div>
        {state.status === "ready" && <DetailBody key={hit.doc_id} detail={state.detail} docId={hit.doc_id} />}
      </div>
      <footer className="lg-detail-foot">
        <Feedback key={hit.doc_id} historyId={historyId} docId={hit.doc_id} />
        {onAsk && <button type="button" className="lg-btn lg-btn-primary" onClick={onAsk}>让智能体对比此案</button>}
      </footer>
    </article>
  );
}
