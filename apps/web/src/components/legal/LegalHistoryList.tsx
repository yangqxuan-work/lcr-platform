import { useState } from "react";
import type { LegalHistoryItem } from "@lcr/shared";
import type { LegalWorkspace } from "../../hooks/useLegalWorkspace.ts";
import { LCRTitle } from "../SessionSidebar.tsx";
import { relativeTime } from "./format.ts";

interface Props {
  workspace: LegalWorkspace;
  onOpen: (id: string) => void;
  onNew: () => void;
}

function metaLine(item: LegalHistoryItem): string {
  const crime = item.crime.slice(0, 2).join("、");
  const when = relativeTime(item.created_at);
  return crime ? `${crime} · ${when}` : when;
}

function HistoryRow({ item, active, onOpen, onRemove }: {
  item: LegalHistoryItem;
  active: boolean;
  onOpen: () => void;
  onRemove: (id: string) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const shortTitle = item.title.length > 14 ? `${item.title.slice(0, 14)}…` : item.title;

  return (
    <li className="lg-hist-item" data-active={active || undefined} data-confirm={confirming || undefined} data-busy={busy || undefined}>
      {confirming ? (
        <div className="lg-hist-confirm" role="group" aria-label="确认删除">
          <span className="lg-hist-confirm-text">删除「{shortTitle}」？</span>
          <button
            type="button"
            className="lg-hist-danger"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void onRemove(item.id).finally(() => { setBusy(false); setConfirming(false); });
            }}
          >
            删除
          </button>
          <button type="button" className="lg-hist-cancel" autoFocus disabled={busy} onClick={() => setConfirming(false)}>取消</button>
        </div>
      ) : (
        <>
          <button type="button" className="lg-hist-open" aria-current={active ? "true" : undefined} onClick={onOpen}>
            <span className="lg-hist-title">{item.title}</span>
            <span className="lg-hist-meta">{metaLine(item)}</span>
          </button>
          <button type="button" className="lg-hist-del" aria-label={`删除检索记录：${item.title}`} onClick={() => setConfirming(true)}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6M14 11v6" />
              <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
            </svg>
          </button>
        </>
      )}
    </li>
  );
}

export function LegalHistoryList({ workspace, onOpen, onNew }: Props) {
  const { items, listStatus, listError, activeId, refresh, remove } = workspace;
  const [removeError, setRemoveError] = useState<string | null>(null);

  const handleRemove = async (id: string) => {
    const error = await remove(id);
    setRemoveError(error);
  };

  const loading = listStatus === "loading" && items.length === 0;
  const empty = !loading && !listError && items.length === 0;
  const error = removeError ?? listError;

  return (
    <div className="lg-hist">
      <div className="lg-hist-head">
        <LCRTitle />
        <button type="button" className="lg-hist-new" onClick={onNew}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <line x1="6" y1="1" x2="6" y2="11" />
            <line x1="1" y1="6" x2="11" y2="6" />
          </svg>
          新检索
        </button>
      </div>
      <nav className="lg-hist-scroll" aria-label="检索历史">
        <h2 className="lg-hist-label">检索历史</h2>
        <div aria-live="polite">
          {loading && <p className="lg-hist-note">正在加载…</p>}
          {empty && <p className="lg-hist-note">还没有检索记录。输入案情，开始第一次检索。</p>}
        </div>
        {error && (
          <div className="lg-hist-note lg-hist-error" role="alert">
            <span>{error}</span>
            {listError && !removeError && <button type="button" className="lg-hist-retry" onClick={() => void refresh()}>重试</button>}
          </div>
        )}
        {items.length > 0 && (
          <ul className="lg-hist-list">
            {items.map((item) => (
              <HistoryRow
                key={item.id}
                item={item}
                active={item.id === activeId}
                onOpen={() => onOpen(item.id)}
                onRemove={handleRemove}
              />
            ))}
          </ul>
        )}
      </nav>
    </div>
  );
}
