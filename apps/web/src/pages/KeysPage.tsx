import { useEffect, useState, type FormEvent } from "react";
import type { KeyGroupSummary } from "@lcr/shared";
import { ApiFailure } from "../api.ts";
import { lcrApi as agentApi } from "../lib/lcr-api.ts";
import { errorText } from "../messages.ts";
import { useI18n } from "@/hooks/useI18n";

// 「我的 Key」：每个用户自己填模型服务的 API Key（ADR D5）。设置面板里的一栏，代替 pi-web 的模型配置。

function failureText(failure: unknown): string {
  if (!(failure instanceof ApiFailure)) return errorText("network_error");
  const text = errorText(failure.code, failure.retryAfter);
  return failure.code === "key_test_failed" && failure.detail ? `${text}（${failure.detail}）` : text;
}

function formatTime(value: number | undefined, locale: string): string {
  if (!value) return "";
  return new Date(value).toLocaleString(locale, { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function KeyGroupCard({ group, onChanged }: { group: KeyGroupSummary; onChanged: (group: KeyGroupSummary) => void }) {
  const { t, locale } = useI18n();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"" | "save" | "delete">("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const inputId = `key-${group.id}`;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !key.trim()) return;
    setBusy("save");
    setError("");
    setSaved(false);
    try {
      const summary = await agentApi.setKey(group.id, key.trim());
      setKey("");
      setSaved(true);
      onChanged(summary);
    } catch (failure) {
      setError(failureText(failure));
    } finally {
      setBusy("");
    }
  };

  const remove = async () => {
    if (busy || !window.confirm(t("keys.deleteConfirm", { name: group.name }))) return;
    setBusy("delete");
    setError("");
    setSaved(false);
    try {
      await agentApi.deleteKey(group.id);
      onChanged({ id: group.id, name: group.name, hint: group.hint, configured: false });
    } catch (failure) {
      setError(failureText(failure));
    } finally {
      setBusy("");
    }
  };

  return (
    <section className="key-card" aria-labelledby={`${inputId}-title`}>
      <div className="key-card-head">
        <h2 id={`${inputId}-title`}>{group.name}</h2>
        {group.configured ? (
          <span className="key-status is-configured">{group.last4 ? t("keys.configuredLast4", { last4: group.last4 }) : t("keys.configured")}</span>
        ) : (
          <span className="key-status">{t("keys.notConfigured")}</span>
        )}
      </div>
      {group.hint && <p className="key-hint">{group.hint}</p>}
      {group.configured && group.updatedAt && <p className="key-meta">{t("keys.updatedAt", { time: formatTime(group.updatedAt, locale) })}</p>}
      <form className="key-form" onSubmit={save}>
        <label className="visually-hidden" htmlFor={inputId}>{t("keys.inputLabel", { name: group.name })}</label>
        <input
          id={inputId}
          className="key-input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={group.configured ? t("keys.placeholderReplace") : t("keys.placeholderNew")}
          value={key}
          onChange={(event) => setKey(event.target.value)}
          disabled={Boolean(busy)}
        />
        <button type="submit" className="btn-primary" disabled={Boolean(busy) || !key.trim()}>
          {busy === "save" ? t("keys.verifying") : t("i18n.save")}
        </button>
        {group.configured && (
          <button type="button" className="btn-secondary" onClick={() => void remove()} disabled={Boolean(busy)}>
            {busy === "delete" ? t("keys.deleting") : t("i18n.delete")}
          </button>
        )}
      </form>
      {error && <p className="key-error" role="alert">{error}</p>}
      {saved && <p className="key-saved" role="status">{t("keys.saved")}</p>}
    </section>
  );
}

export function KeysPage({ onChanged }: { onChanged?: () => void } = {}) {
  const { t } = useI18n();
  const [groups, setGroups] = useState<KeyGroupSummary[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    agentApi.keys().then(
      (response) => {
        if (!cancelled) setGroups(response.groups);
      },
      (failure) => {
        if (!cancelled) setError(failureText(failure));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // onChanged 让外面刷新模型列表：填了 Key 才有可选的模型。
  const replace = (next: KeyGroupSummary) => {
    setGroups((list) => list?.map((group) => (group.id === next.id ? next : group)) ?? list);
    onChanged?.();
  };

  return (
    <div className="page">
      <div className="page-inner">
        <h1 className="page-title">{t("keys.title")}</h1>
        {error && <p className="page-error" role="alert">{error}</p>}
        {groups === null && !error && <p className="page-status" role="status">{t("feedback.loading")}</p>}
        {groups?.length === 0 && <p className="page-status">{t("keys.empty")}</p>}
        {groups?.map((group) => <KeyGroupCard key={group.id} group={group} onChanged={replace} />)}
      </div>
    </div>
  );
}
