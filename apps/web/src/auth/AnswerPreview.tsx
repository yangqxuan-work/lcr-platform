import { useI18n } from "../hooks/useI18n";
import { authText } from "./auth-text.ts";

function ToolRow({ name }: { name: string }) {
  return (
    <div className="preview-tool">
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span className="preview-tool-name">{name}</span>
    </div>
  );
}

/** 登录页右侧的回答示例：一条虚构案情、两行工具调用，以及一句带出处的证据句。不含任何分数或统计。 */
export function AnswerPreview() {
  const { locale } = useI18n();
  const p = authText(locale).preview;
  return (
    <div className="preview">
      <h2 className="preview-heading">{p.title}</h2>
      <p className="preview-lede">{p.lede}</p>
      <div className="preview-window">
        <div className="preview-header">{p.header}</div>
        <div className="preview-body">
          <p className="preview-user">{p.userMessage}</p>
          <div className="preview-tools">
            <ToolRow name={p.toolSearch} />
            <ToolRow name={p.toolEvidence} />
          </div>
          <section className="preview-section">
            <h3>{p.evidenceTitle}</h3>
            <blockquote className="preview-quote">
              <p>
                {p.quoteBefore}
                <mark>{p.quoteMark}</mark>
                {p.quoteAfter}
              </p>
              <footer>{p.evidenceSource} · {p.verified}</footer>
            </blockquote>
          </section>
          <section className="preview-section">
            <h3>{p.similarTitle}</h3>
            <p>{p.similar}</p>
          </section>
        </div>
      </div>
      <p className="preview-caption">{p.caption}</p>
    </div>
  );
}
