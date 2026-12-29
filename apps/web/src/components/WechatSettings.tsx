"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WechatState, WechatStatus } from "@lcr/shared";
import { useI18n } from "@/hooks/useI18n";
import { qrSvg } from "@/lib/qr-svg";
import { isWaiting, WECHAT_POLL_MS, wechatApi } from "@/lib/wechat-api";
import { ConfigButton } from "@/components/SettingsUi";
import "../styles/wechat.css";

// 设置里的「微信连接」：连接、等扫码、已连接、失败、解绑。二维码在浏览器本地生成。

function QrCode({ text, label }: { text: string; label: string }) {
  const svg = useMemo(() => qrSvg(text), [text]);
  return (
    <svg className="wx-qr" role="img" aria-label={label} viewBox={`0 0 ${svg.size} ${svg.size}`} shapeRendering="crispEdges">
      <rect width={svg.size} height={svg.size} fill="#fff" />
      <path d={svg.path} fill="#000" />
    </svg>
  );
}

export function WechatSettings() {
  const { t, locale } = useI18n();
  const [status, setStatus] = useState<WechatStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [unbound, setUnbound] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(async (action: () => Promise<WechatStatus>, afterUnbind = false) => {
    setBusy(true);
    setFailed(false);
    try {
      const next = await action();
      if (!alive.current) return;
      setStatus(next);
      setUnbound(afterUnbind);
    } catch {
      if (alive.current) setFailed(true);
    } finally {
      if (alive.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void run(wechatApi.status);
  }, [run]);

  const waiting = isWaiting(status);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      wechatApi.status().then(
        (next) => {
          if (alive.current) setStatus(next);
        },
        () => undefined,
      );
    }, WECHAT_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting]);

  const state: WechatState | "unbound" = unbound ? "unbound" : status?.state ?? "none";
  const connectedAt = status?.connected_at ? new Date(status.connected_at).toLocaleString(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";

  return (
    <div className="page">
      <div className="page-inner wx-page">
        <h1 className="page-title">{t("wx.title")}</h1>
        <p className="wx-intro">{t("wx.intro")}</p>

        {status === null && !failed && <p className="page-status" role="status">{t("wx.loading")}</p>}
        {status !== null && (
          <section className="wx-card" aria-live="polite">
            <div className="wx-state-row">
              <span className={`wx-dot wx-dot-${state}`} aria-hidden="true" />
              <strong className="wx-state">{t(`wx.state.${state}`)}</strong>
              {state === "connected" && connectedAt && <span className="wx-meta">{t("wx.connectedAt", { time: connectedAt })}</span>}
            </div>
            {status.message && state !== "unbound" && <p className="wx-message">{status.message}</p>}
            {unbound && <p className="wx-message">{t("wx.unboundDone")}</p>}

            {waiting && status.qr && (
              <div className="wx-scan">
                <QrCode text={status.qr} label={t("wx.qrAlt")} />
                <p className="wx-hint">{t("wx.scanHint")}</p>
              </div>
            )}

            {confirming ? (
              <div className="wx-confirm" role="alertdialog" aria-label={t("wx.unbind")}>
                <p>{t("wx.unbindConfirm")}</p>
                <div className="wx-actions">
                  <ConfigButton variant="danger" disabled={busy} onClick={() => { setConfirming(false); void run(wechatApi.unbind, true); }}>{t("wx.unbindYes")}</ConfigButton>
                  <ConfigButton disabled={busy} onClick={() => setConfirming(false)}>{t("wx.cancel")}</ConfigButton>
                </div>
              </div>
            ) : (
              <div className="wx-actions">
                {(state === "none" || state === "unbound") && <ConfigButton variant="primary" disabled={busy} onClick={() => void run(wechatApi.connect)}>{t("wx.connect")}</ConfigButton>}
                {state === "failed" && <ConfigButton variant="primary" disabled={busy} onClick={() => void run(wechatApi.reconnect)}>{t("wx.reconnect")}</ConfigButton>}
                {state === "connected" && <ConfigButton disabled={busy} onClick={() => void run(wechatApi.reconnect)}>{t("wx.reconnect")}</ConfigButton>}
                {waiting && <ConfigButton disabled={busy} onClick={() => void run(wechatApi.unbind, false)}>{t("wx.cancel")}</ConfigButton>}
                {(state === "connected" || state === "failed") && <ConfigButton variant="danger" disabled={busy} onClick={() => setConfirming(true)}>{t("wx.unbind")}</ConfigButton>}
              </div>
            )}
          </section>
        )}
        {failed && <p className="page-error" role="alert">{t("wx.error")}</p>}
        <p className="wx-note">{t("wx.note")}</p>
      </div>
    </div>
  );
}
