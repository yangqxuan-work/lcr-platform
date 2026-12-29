import { useEffect, useState, type ReactNode } from "react";
import type { LegalExample } from "@lcr/shared";
import type { LegalWorkspace } from "../../hooks/useLegalWorkspace.ts";
import { legalApi } from "../../lib/legal-api.ts";
import "../../styles/legal.css";
import { LegalHome } from "./LegalHome.tsx";
import { LegalResult } from "./LegalResult.tsx";
import { StageProgress } from "./StageProgress.tsx";

/** 类案检索：首页只有一个输入框；检索后左边是候选案例，右边是选中的案例。 */
export function LegalWorkbench({ workspace }: { workspace: LegalWorkspace }) {
  const { current, opening, openStage, openError, accept, startNew, retryOpen } = workspace;
  const [draft, setDraft] = useState("");
  const [examples, setExamples] = useState<LegalExample[]>([]);

  useEffect(() => {
    let cancelled = false;
    legalApi.examples().then(
      (response) => { if (!cancelled) setExamples(response.examples); },
      () => { /* 没有示例就不显示示例按钮 */ },
    );
    return () => { cancelled = true; };
  }, []);

  let body: ReactNode;
  if (opening) {
    body = <div className="lg-open-stage"><StageProgress view={openStage} plainLabel="正在打开检索记录…" /></div>;
  } else if (openError) {
    body = (
      <div className="lg-open-error">
        <div className="lg-state lg-state-error" role="alert">
          <p>{openError}</p>
          <div className="lg-row">
            <button type="button" className="lg-btn lg-btn-secondary" onClick={retryOpen}>重试</button>
            <button type="button" className="lg-btn" onClick={startNew}>新检索</button>
          </div>
        </div>
      </div>
    );
  } else if (current) {
    body = <LegalResult key={current.id} retrieval={current} onNew={startNew} />;
  } else {
    body = (
      <LegalHome
        draft={draft}
        onDraft={setDraft}
        examples={examples}
        onRetrieved={(retrieval) => { setDraft(""); accept(retrieval); }}
      />
    );
  }

  return <div className="lg-root">{body}</div>;
}
