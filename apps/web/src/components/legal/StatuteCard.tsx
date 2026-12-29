import type { LegalStatuteCardItem, LegalStatuteDetails } from "@lcr/shared";

// 对话里的北大法宝法条卡片：展示「用北大法宝查了什么、查到了什么、核验结果如何」。
// 数据来自法条工具 details（服务端已脱敏，不含内部编号和令牌）。

function StatuteBlock({ statute, showLink = true }: { statute: LegalStatuteCardItem; showLink?: boolean }) {
  const meta = [statute.kind, statute.issued_by].filter(Boolean).join(" · ");
  const link = statute.url.startsWith("https://www.pkulaw.com/") ? statute.url : "";
  return (
    <li className="lg-statute-item">
      <div className="lg-statute-head">
        <strong>《{statute.law}》{statute.article}</strong>
        {meta && <span className="lg-statute-meta">{meta}</span>}
      </div>
      <div className="lg-statute-text">{statute.text}</div>
      {showLink && link && (
        <a className="lg-statute-link" href={link} target="_blank" rel="noopener noreferrer">
          北大法宝原文 ↗
        </a>
      )}
    </li>
  );
}

const ACTION_LABEL: Record<LegalStatuteDetails["action"], string> = {
  find: "按案情查找相关法条",
  get: "查询条文原文",
  verify: "核验拟引用法条",
};

function StatusIcon({ ok }: { ok: boolean }) {
  return <span className="lg-statute-status" data-ok={ok || undefined} aria-hidden="true">{ok ? "✓" : "✗"}</span>;
}

export function StatuteCard({ details }: { details: LegalStatuteDetails }) {
  if (details.action === "find") {
    const query = [details.query.crime, details.query.textPreview].filter(Boolean).join(" · ");
    return (
      <div className="lg-card lg-statute-card">
        <div className="lg-card-head">
          <strong>北大法宝 · {ACTION_LABEL.find}</strong>
          <span className="lg-statute-source">来源：北大法宝</span>
        </div>
        {query && <p className="lg-hint">检索条件：{query}</p>}
        {details.statutes.length === 0 ? (
          <p className="lg-hint">没有查到现行有效的候选法条。</p>
        ) : (
          <>
            <p className="lg-hint">返回 {details.statutes.length} 条现行有效候选（尚未核验）：</p>
            <ul className="lg-statute-list">
              {details.statutes.map((statute, index) => (
                <StatuteBlock key={`${statute.law}-${statute.article}-${index}`} statute={statute} />
              ))}
            </ul>
          </>
        )}
      </div>
    );
  }

  if (details.action === "get") {
    const title = `《${details.query.law_title}》${details.query.article_number}`;
    return (
      <div className="lg-card lg-statute-card">
        <div className="lg-card-head">
          <strong>北大法宝 · {ACTION_LABEL.get}</strong>
          <span className="lg-statute-source">来源：北大法宝</span>
        </div>
        <p className="lg-hint">查询：{title}</p>
        {details.statute ? (
          <ul className="lg-statute-list"><StatuteBlock statute={details.statute} /></ul>
        ) : (
          <p className="lg-hint">没有查到这条现行有效条文。</p>
        )}
      </div>
    );
  }

  const passed = details.checks.filter((check) => check.status === "matched").length;
  const failed = details.checks.length - passed;
  return (
    <div className="lg-card lg-statute-card">
      <div className="lg-card-head">
        <strong>北大法宝 · {ACTION_LABEL.verify}</strong>
        <span className="lg-statute-source">来源：北大法宝</span>
      </div>
      <p className="lg-hint">
        核验 {details.checks.length} 条：通过 {passed} 条{failed > 0 ? `，未通过 ${failed} 条` : ""}
      </p>
      <ul className="lg-statute-list">
        {details.checks.map((check, index) => (
          <li key={`${check.law_title}-${check.article_number}-${index}`} className="lg-statute-check">
            <div className="lg-statute-head">
              <StatusIcon ok={check.status === "matched"} />
              <strong>《{check.law_title}》{check.article_number}</strong>
              <span className="lg-statute-meta">
                {check.status === "matched" ? "核验通过 · 现行有效" : check.status === "uncertain" ? "无法确认" : "未找到"}
              </span>
            </div>
            {check.statute ? (
              <>
                <div className="lg-statute-text">{check.statute.text}</div>
                {check.statute.url.startsWith("https://www.pkulaw.com/") && (
                  <a className="lg-statute-link" href={check.statute.url} target="_blank" rel="noopener noreferrer">
                    北大法宝原文 ↗
                  </a>
                )}
              </>
            ) : (
              check.note && <p className="lg-hint">{check.note}</p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
