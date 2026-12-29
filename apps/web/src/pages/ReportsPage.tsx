import { useEffect, useState } from "react";
import type { ReportSummary } from "@lcr/shared";
import { ApiFailure } from "../api.ts";
import { lcrApi, reportFilePath } from "../lib/lcr-api.ts";
import { errorText } from "../messages.ts";
import { useI18n } from "@/hooks/useI18n";

// 「我的报告」：助手写在 workspace/reports 下的报告。设置面板里的一栏，只列清单；
// 点开后交给右侧的文件查看器（pi-web 的 FileViewer）显示，和对话里点报告链接是同一个地方。

function failureText(failure: unknown): string {
  return errorText(failure instanceof ApiFailure ? failure.code : "network_error");
}

function formatTime(value: string, locale: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

export function ReportsPage({ onOpenFile }: { onOpenFile: (filePath: string) => void }) {
  const { t, locale } = useI18n();
  const [reports, setReports] = useState<ReportSummary[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    lcrApi.reports().then(
      (response) => {
        if (!cancelled) setReports(response.reports);
      },
      (failure) => {
        if (!cancelled) setError(failureText(failure));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="page">
      <div className="page-inner">
        <h1 className="page-title">{t("rep2.title")}</h1>
        {error && <p className="page-error" role="alert">{error}</p>}
        {reports === null && !error && <p className="page-status" role="status">{t("feedback.loading")}</p>}
        {reports?.length === 0 && <p className="page-status">{t("rep2.empty")}</p>}
        {Boolean(reports?.length) && (
          <ul className="reports-list">
            {reports?.map((item) => (
              <li key={item.path}>
                <button type="button" className="report-item" onClick={() => onOpenFile(reportFilePath(item.path))}>
                  <span className="report-name">{item.name}</span>
                  {item.kind === "html" && <span className="report-kind-badge">{t("reports.kindHtml")}</span>}
                  <span className="report-meta">{formatTime(item.modified, locale)} · {formatSize(item.size)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
