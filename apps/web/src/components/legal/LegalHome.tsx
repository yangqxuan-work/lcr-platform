import { useRef, useState, type KeyboardEvent } from "react";
import type { LegalExample, LegalRetrieval } from "@lcr/shared";
import { isPrecomputedMiss, isServiceUnavailable, legalApi, legalErrorMessage } from "../../lib/legal-api.ts";
import { QUERY_TEXT_MAX } from "../../lib/legal-prompts.ts";
import { useSearchStage } from "../../hooks/useStage.ts";
import { queryProblem } from "./format.ts";
import { StageProgress } from "./StageProgress.tsx";

interface Props {
  draft: string;
  onDraft: (text: string) => void;
  examples: LegalExample[];
  onRetrieved: (retrieval: LegalRetrieval) => void;
}

interface Problem {
  message: string;
  retryable: boolean;
  /** 本地演示模式下这段案情没有预计算结果。 */
  miss: boolean;
}

const PLACEHOLDER = "例如：被告人张某深夜撬开某小区一楼住户的窗户入室，盗走现金 3000 元和一部手机，案发后被抓获，如实供述并退赔了被害人损失……";

export function LegalHome({ draft, onDraft, examples, onRetrieved }: Props) {
  const [searching, setSearching] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const ticket = useRef(0);
  const stage = useSearchStage();

  const length = draft.trim().length;
  const tooLong = length > QUERY_TEXT_MAX;

  const submit = async () => {
    if (searching) return;
    const invalid = queryProblem(draft);
    if (invalid) {
      setProblem({ message: invalid, retryable: false, miss: false });
      textRef.current?.focus();
      return;
    }
    const mine = ++ticket.current;
    setSearching(true);
    setProblem(null);
    let result: LegalRetrieval | null = null;
    // 只有最后一次请求的结果才会被接受；取消、失败和重复提交都会让旧请求作废。
    const run = stage.begin(() => { if (mine === ticket.current && result) onRetrieved(result); });
    try {
      const got = await legalApi.retrieve(draft.trim());
      if (mine !== ticket.current) return;
      result = got;
      run.resolve(got.source === "exact" || got.source === "reused" ? "precomputed" : "live");
    } catch (error) {
      if (mine !== ticket.current) return;
      stage.cancel();
      setProblem({ message: legalErrorMessage(error), retryable: isServiceUnavailable(error), miss: isPrecomputedMiss(error) });
      setSearching(false);
    }
  };

  const cancel = () => {
    ticket.current += 1;
    stage.cancel();
    setSearching(false);
    window.setTimeout(() => textRef.current?.focus(), 0);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  };

  const useExample = (example: LegalExample) => {
    onDraft(example.text);
    setProblem(null);
    textRef.current?.focus();
  };

  return (
    <div className="lg-home">
      <div className="lg-home-main">
        <h1 className="lg-home-title">刑事类案检索</h1>
        <p className="lg-home-sub">输入一段刑事案件事实，查找案情相近的已决判例，逐句看清可比的关键事实和裁判结果。</p>
        <p className="lg-home-tips">写清楚这几点，结果更准：行为方式 · 侵害对象 · 数额或后果 · 自首、退赃、谅解等量刑情节</p>
        {searching ? (
          <StageProgress view={stage.view} text={draft.trim()} plainLabel="正在检索…" onSkip={stage.skip} onCancel={cancel} />
        ) : (
          <>
            <label className="lg-sr" htmlFor="lg-query-input">案情描述</label>
            <textarea
              id="lg-query-input"
              ref={textRef}
              className="lg-home-input"
              rows={7}
              value={draft}
              placeholder={PLACEHOLDER}
              aria-describedby="lg-query-help"
              aria-invalid={tooLong || undefined}
              onChange={(event) => { onDraft(event.target.value); if (problem) setProblem(null); }}
              onKeyDown={onKeyDown}
            />
            <div className="lg-home-bar">
              <span id="lg-query-help" className="lg-hint">按 Ctrl + Enter 或 ⌘ + Enter 也可以检索</span>
              <button type="button" className="lg-btn lg-btn-primary lg-home-go" disabled={length === 0} onClick={() => void submit()}>
                检索类案
              </button>
            </div>
            <div className="lg-home-msg" aria-live="polite">
              {tooLong && <span className="lg-error-text" role="alert">{queryProblem(draft)}</span>}
              {!tooLong && problem && !problem.miss && (
                <span className="lg-error-text" role="alert">
                  {problem.message}
                  {problem.retryable && <button type="button" className="lg-btn lg-btn-secondary lg-inline-btn" onClick={() => void submit()}>重试</button>}
                </span>
              )}
            </div>
            {!tooLong && problem?.miss && (
              <div className="lg-miss" role="alert">
                <p className="lg-miss-title">{problem.message}</p>
                <p className="lg-hint">请补充罪名、行为方式、数额或后果等事实后再试，或者从下方示例开始。</p>
              </div>
            )}
            {examples.length > 0 && (
              <div className="lg-home-examples" role="group" aria-label="示例案情">
                <span className="lg-hint">示例案情</span>
                {examples.map((example, index) => (
                  <button key={`${index}-${example.title}`} type="button" className="lg-btn lg-btn-chip" onClick={() => useExample(example)}>
                    {example.title}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
      <p className="lg-footer">仅收录刑事案件 · 检索结果仅供参考，不构成法律意见</p>
    </div>
  );
}
