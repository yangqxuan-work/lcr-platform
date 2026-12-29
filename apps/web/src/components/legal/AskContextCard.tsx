import type { AskContext } from "../../lib/ask-context.ts";
import { quickQuestions } from "../../lib/legal-prompts.ts";
import { LevelBadge } from "./LevelBadge.tsx";

interface Props {
  context: AskContext;
  /** 把一句短问题发给智能体；关联的检索由发送时统一带上。 */
  send: (question: string) => void;
  onBack: () => void;
}

/** 从检索结果进入对话时，显示在输入框上方的上下文卡片：一份关联案情（全文）、最相关的案例和几个快捷问题。 */
export function AskContextCard({ context, send, onBack }: Props) {
  const focus = context.cases.find((item) => item.docId === context.docId);
  const questions = quickQuestions(Boolean(focus));
  return (
    <section className="lg-ask" aria-label="本次检索的上下文">
      <div className="lg-ask-head">
        <span className="lg-ask-title">就这次检索继续提问</span>
        <button type="button" className="lg-link" onClick={onBack}>回到检索结果</button>
      </div>
      <div className="lg-ask-text">{context.queryText}</div>
      {context.cases.length > 0 && (
        <ul className="lg-ask-cases" aria-label="最相关的案例">
          {context.cases.map((item) => (
            <li key={item.docId} className="lg-ask-case" aria-current={item.docId === context.docId ? "true" : undefined}>
              <span className="lg-ask-rank" aria-hidden="true">{item.rank}</span>
              <span className="lg-ask-case-title">{item.title}</span>
              {context.close && <LevelBadge level={item.level} />}
            </li>
          ))}
        </ul>
      )}
      <div className="lg-ask-quick" role="group" aria-label="快捷问题">
        {questions.map((item) => (
          <button key={item.label} type="button" className="lg-btn lg-btn-chip" onClick={() => send(item.question)}>{item.label}</button>
        ))}
      </div>
    </section>
  );
}
