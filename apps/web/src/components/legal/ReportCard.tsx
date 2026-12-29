import { useEffect, useState } from "react";
import type { ReportContent } from "@lcr/shared";
import { fetchReport, isServiceUnavailable, legalErrorMessage } from "../../lib/legal-api.ts";
import "../../styles/legal.css";
import { Modal } from "./Modal.tsx";

type State =
  | { status: "loading" }
  | { status: "error"; message: string; retryable: boolean }
  | { status: "ready"; report: ReportContent };

/** 报告全文。HTML 报告放进没有任何权限的沙箱 iframe，不执行里面的脚本。 */
function ReportViewer({ path, onClose }: { path: string; onClose: () => void }) {
  const [state, setState] = useState<State>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    fetchReport(path).then(
      (report) => { if (!cancelled) setState({ status: "ready", report }); },
      (error: unknown) => { if (!cancelled) setState({ status: "error", message: legalErrorMessage(error), retryable: isServiceUnavailable(error) }); },
    );
    return () => { cancelled = true; };
  }, [path, attempt]);

  return (
    <Modal title="类案检索报告" onClose={onClose}>
      <div aria-live="polite">
        {state.status === "loading" && <p className="lg-state">正在读取报告…</p>}
        {state.status === "error" && (
          <div className="lg-state lg-state-error" role="alert">
            <p>{state.message}</p>
            {state.retryable && <button type="button" className="lg-btn lg-btn-secondary" onClick={() => setAttempt((n) => n + 1)}>重试</button>}
          </div>
        )}
      </div>
      {state.status === "ready" &&
        (state.report.kind === "html" ? (
          <iframe className="lg-report-frame" title={state.report.name} sandbox="" srcDoc={state.report.content} />
        ) : (
          <pre className="lg-code lg-report-text">{state.report.content}</pre>
        ))}
    </Modal>
  );
}

/** 聊天里的「报告已生成」卡片。 */
export function ReportCard({ path }: { path: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="lg-card lg-card-report">
      <div className="lg-card-head">
        <b>类案检索报告已生成</b>
        <span className="lg-hint">{path.split("/").pop()}</span>
      </div>
      <p className="lg-hint">报告内容仅供参考，不构成法律意见。</p>
      <button type="button" className="lg-btn lg-btn-secondary" onClick={() => setOpen(true)}>打开报告</button>
      {open && <ReportViewer path={path} onClose={() => setOpen(false)} />}
    </div>
  );
}
