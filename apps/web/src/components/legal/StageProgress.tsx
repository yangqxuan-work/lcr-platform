import type { StageView } from "../../lib/stage-timeline.ts";

interface Props {
  view: StageView | null;
  /** 正在检索的案情原文，没有时不显示。 */
  text?: string;
  plainLabel: string;
  /** 分步展示预计算结果时可以直接跳到结果。 */
  onSkip?: () => void;
  /** 请求还没回来时可以取消，回到输入框。 */
  onCancel?: () => void;
}

function Check() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M3.5 8.5l3 3 6-6.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** 检索过程：请求在途时一行「正在检索」；预计算结果分三步依次打勾；偏好减少动画时只有一行文字。 */
export function StageProgress({ view, text, plainLabel, onSkip, onCancel }: Props) {
  const labels = view?.labels ?? [];
  const done = view?.done ?? 0;
  const precomputed = view?.precomputed === true;
  const working = labels[Math.min(done, labels.length - 1)] ?? plainLabel;
  return (
    <div className="lg-stage" role="status" aria-live="polite" aria-busy="true">
      {text && <p className="lg-stage-query">{text}</p>}
      {labels.length > 0 ? (
        <>
          <div className="lg-stage-bar" aria-hidden="true"><span style={{ width: `${Math.round((done / labels.length) * 100)}%` }} /></div>
          <ol className="lg-stage-list" aria-hidden="true">
            {labels.map((label, index) => {
              const state = index < done ? "done" : index === done ? "work" : "wait";
              return (
                <li key={label} data-state={state}>
                  <span className="lg-stage-mark">{state === "done" ? <Check /> : null}</span>
                  <span className="lg-stage-label">{label}</span>
                </li>
              );
            })}
          </ol>
          <span className="lg-sr">{done >= labels.length ? "即将显示结果" : `${working}…`}</span>
        </>
      ) : (
        <p className="lg-stage-plain">{plainLabel}</p>
      )}
      {(precomputed || onCancel) && (
        <div className="lg-stage-foot">
          {precomputed && onSkip && <button type="button" className="lg-link" onClick={onSkip}>跳过</button>}
          {!precomputed && onCancel && <button type="button" className="lg-link" onClick={onCancel}>取消</button>}
        </div>
      )}
    </div>
  );
}
