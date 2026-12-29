import { useState, useEffect, useCallback, useRef, type ChangeEvent, type CSSProperties } from "react";
import { MAX_SKILL_BODY_BYTES, type UserSkillDetail as Skill } from "@lcr/shared";
import { useI18n } from "@/hooks/useI18n";
import { extensionsApi, type SkillMarketItem } from "@/lib/extensions-api";
import { getLastSettingsSelection, setLastSettingsSelection } from "@/lib/settings-navigation";
import { ApiFailure } from "../api.ts";
import { errorText } from "../messages.ts";
import {
  ConfigButton,
  ConfigDetail,
  ConfigDetailActions,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigDetailStack,
  ConfigDetailTitle,
  ConfigEmptyState,
  ConfigField,
  ConfigFooter,
  ConfigListAction,
  ConfigPanelShell,
  ConfigSidebar,
  ConfigSidebarItem,
  ConfigSidebarList,
  ConfigSidebarText,
  ConfigSplitView,
  ConfigStatusDot,
  ConfigSwitch,
} from "./SettingsUi";

// 沿用原版 pi-web SkillsConfig 的布局；数据是当前用户自己的技能（extensionsApi），
// 没有 global/project 作用域、文件路径和更新检查。

/** settings-navigation 只有带键才记住技能页的选中项。 */
const SELECTION_SCOPE = "user";

interface SkillForm {
  name: string;
  description: string;
  content: string;
}

const EMPTY_FORM: SkillForm = { name: "", description: "", content: "" };

export function failureText(failure: unknown): string {
  if (failure instanceof ApiFailure) return failure.detail ?? errorText(failure.code, failure.retryAfter);
  return errorText("network_error");
}

/** 从导入的 .md 里解析 frontmatter 的 name/description，其余部分当正文。 */
function parseSkillFile(text: string): SkillForm {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { ...EMPTY_FORM, content: text };
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (value.startsWith('"')) {
      try {
        value = JSON.parse(value);
      } catch {
        // 不是合法的 JSON 字符串就按原文用。
      }
    }
    if (key === "name" || key === "description") meta[key] = value;
  }
  return { name: meta.name ?? "", description: meta.description ?? "", content: text.slice(match[0].length).replace(/^\r?\n/, "") };
}

export function orderSkillsByDormancy<T extends Pick<Skill, "enabled">>(skills: T[]): T[] {
  return [...skills.filter((skill) => skill.enabled), ...skills.filter((skill) => !skill.enabled)];
}

export const inputStyle: CSSProperties = {
  padding: "7px 10px",
  fontSize: 12,
  background: "var(--bg-panel)",
  border: "1px solid var(--border)",
  borderRadius: 6,
  color: "var(--text)",
  outline: "none",
  width: "100%",
  boxSizing: "border-box",
};

export const errorStyle: CSSProperties = { fontSize: 12, color: "#f87171", overflowWrap: "anywhere" };

/** 读用户选的 .md；太大返回错误文字。 */
async function readSkillFile(file: File): Promise<SkillForm | string> {
  if (file.size > MAX_SKILL_BODY_BYTES + 4 * 1024) return errorText("skill_too_large");
  return parseSkillFile(await file.text());
}

/** 新建或编辑一个技能：编辑时名字不能改（它就是目录名）。 */
function SkillEditor({
  editingName,
  initial,
  onSaved,
  onCancel,
}: {
  editingName: string | null;
  initial: SkillForm;
  onSaved: (skill: Skill) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<SkillForm>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const saved = editingName
        ? await extensionsApi.updateSkill(editingName, { description: draft.description, content: draft.content })
        : await extensionsApi.createSkill({ name: draft.name.trim(), description: draft.description, content: draft.content });
      onSaved(saved);
    } catch (e) {
      setError(failureText(e));
    } finally {
      setBusy(false);
    }
  };

  const onImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const parsed = await readSkillFile(file);
    if (typeof parsed === "string") {
      setError(parsed);
      return;
    }
    setError(null);
    setDraft((current) => ({
      name: editingName ? current.name : parsed.name || current.name,
      description: parsed.description || current.description,
      content: parsed.content,
    }));
  };

  return (
    <>
      <ConfigField label="Name">
        {editingName ? (
          <span className="skill-name-value">{editingName}</span>
        ) : (
          <input
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            placeholder="daily-report"
            maxLength={64}
            disabled={busy}
            style={inputStyle}
          />
        )}
      </ConfigField>
      <ConfigField label="Description">
        <input
          value={draft.description}
          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
          maxLength={1024}
          disabled={busy}
          style={inputStyle}
        />
      </ConfigField>
      <ConfigField label="Content">
        <textarea
          value={draft.content}
          onChange={(e) => setDraft({ ...draft, content: e.target.value })}
          rows={14}
          disabled={busy}
          style={{ ...inputStyle, resize: "vertical", fontFamily: "var(--font-mono)", lineHeight: 1.6 }}
        />
      </ConfigField>
      {error && <div style={errorStyle} role="alert">{error}</div>}
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <ConfigButton variant="primary" onClick={() => void save()} disabled={busy}>
          {busy ? t("i18n.saving") : t("i18n.save")}
        </ConfigButton>
        <ConfigButton onClick={onCancel} disabled={busy}>{t("i18n.cancel")}</ConfigButton>
        <ConfigButton variant="ghost" onClick={() => fileRef.current?.click()} disabled={busy}>{t("skills2.importMd")}</ConfigButton>
        <input
          ref={fileRef}
          type="file"
          accept=".md,text/markdown,text/plain"
          className="visually-hidden"
          onChange={(e) => void onImport(e)}
        />
      </div>
    </>
  );
}

function SkillDetail({
  skill,
  onToggle,
  toggling,
  saveError,
  onSaved,
  onDelete,
}: {
  skill: Skill;
  onToggle: (skill: Skill) => void;
  toggling: boolean;
  saveError: string | null;
  onSaved: (skill: Skill) => void;
  onDelete: (skill: Skill) => void;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const enabled = skill.enabled;

  return (
    <ConfigDetailStack>
      {/* Name + toggle, with a stable status row below. */}
      <div className="skill-detail-heading">
        <ConfigDetailHeader>
          <ConfigDetailHeaderInfo>
            <span className="config-detail-path">{skill.name}</span>
          </ConfigDetailHeaderInfo>
          <ConfigDetailActions>
            <ConfigSwitch
              checked={enabled}
              loading={toggling}
              label={enabled ? t("i18n.visibleInPrompt") : t("i18n.hiddenFromPrompt")}
              onChange={() => onToggle(skill)}
            />
            {!editing && (
              <ConfigButton size="small" onClick={() => setEditing(true)}>{t("skills2.edit")}</ConfigButton>
            )}
            <ConfigButton size="small" variant="danger" onClick={() => onDelete(skill)} disabled={toggling}>
              {t("i18n.delete")}
            </ConfigButton>
          </ConfigDetailActions>
        </ConfigDetailHeader>
        <div className="skill-detail-status-row">
          {skill.truncated && (
            <span style={{ fontSize: 11, color: "#d97706" }}>{t("skills2.truncated")}</span>
          )}
          {saveError && <span style={errorStyle}>{saveError}</span>}
        </div>
      </div>

      {editing ? (
        <SkillEditor
          editingName={skill.name}
          initial={{ name: skill.name, description: skill.description, content: skill.content }}
          onSaved={(saved) => {
            setEditing(false);
            onSaved(saved);
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <>
          <ConfigField label="Name">
            <span className="skill-name-value">{skill.name}</span>
          </ConfigField>
          <ConfigField label="Description">
            <span className="skill-description">{skill.description}</span>
          </ConfigField>
        </>
      )}
    </ConfigDetailStack>
  );
}

function AddSkillPanel({
  installedNames,
  onInstalled,
  onCreate,
}: {
  installedNames: ReadonlySet<string>;
  onInstalled: () => void;
  /** 手写或从 .md 导入：切到新建表单。 */
  onCreate: (initial: SkillForm) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SkillMarketItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [newlyInstalled, setNewlyInstalled] = useState<Set<string>>(new Set());
  const inputRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const search = useCallback(async (q: string) => {
    if (!q.trim()) return;
    setSearching(true);
    setSearchError(null);
    setResults([]);
    try {
      const { results: found } = await extensionsApi.searchSkills(q.trim());
      setResults(found);
      if (found.length === 0) setSearchError(t("i18n.noSkills"));
    } catch (e) {
      setSearchError(failureText(e));
    } finally {
      setSearching(false);
    }
  }, [t]);

  const install = useCallback(async (item: SkillMarketItem) => {
    setInstalling(item.package);
    setInstallError(null);
    try {
      await extensionsApi.installSkill(item.package);
      setNewlyInstalled((prev) => new Set(prev).add(item.name));
      onInstalled();
    } catch (e) {
      setInstallError(failureText(e));
    } finally {
      setInstalling(null);
    }
  }, [onInstalled]);

  const onImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const parsed = await readSkillFile(file);
    if (typeof parsed === "string") setInstallError(parsed);
    else onCreate(parsed);
  };

  return (
    <ConfigDetailStack className="is-full-height">
      {/* ── Header area ── */}
      <div style={{ display: "flex", flexDirection: "column", gap: 12, marginBottom: 20 }}>
        <ConfigDetailTitle>{t("i18n.addSkill")}</ConfigDetailTitle>

        {/* Search row */}
        <div style={{ display: "flex", gap: 8 }}>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void search(query);
            }}
            placeholder={t("i18n.skillSearchPlaceholder")}
            style={{ ...inputStyle, flex: 1, width: "auto" }}
          />
          <ConfigButton variant="primary" onClick={() => void search(query)} disabled={searching || !query.trim()}>
            {searching ? t("i18n.searching") : t("i18n.search")}
          </ConfigButton>
        </div>

        {/* Write one or import a .md */}
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <ConfigButton size="small" onClick={() => onCreate(EMPTY_FORM)}>{t("skills2.new")}</ConfigButton>
          <ConfigButton size="small" onClick={() => fileRef.current?.click()}>{t("skills2.importMd")}</ConfigButton>
          <input
            ref={fileRef}
            type="file"
            accept=".md,text/markdown,text/plain"
            className="visually-hidden"
            onChange={(e) => void onImport(e)}
          />
        </div>

        {/* Errors */}
        {searchError && <div style={{ fontSize: 12, color: "#f87171" }}>{searchError}</div>}
        {installError && <div style={{ ...errorStyle, wordBreak: "break-word" }}>{installError}</div>}
      </div>

      {/* ── Results list ── */}
      {results.length > 0 ? (
        <div style={{ flex: 1, overflowY: "auto" }}>
          {results.map((r) => {
            const isInstalled = installedNames.has(r.name) || newlyInstalled.has(r.name);
            const isInstalling = installing === r.package;
            // split "owner/repo@skill" for cleaner display
            const atIdx = r.package.indexOf("@");
            const repopart = atIdx > -1 ? r.package.slice(0, atIdx) : r.package;
            const skillpart = atIdx > -1 ? r.package.slice(atIdx + 1) : null;
            return (
              <div
                key={r.package}
                style={{ display: "flex", alignItems: "center", gap: 14, padding: "12px 0", borderBottom: "1px solid var(--border)" }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  {/* skill name prominent */}
                  <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text)", marginBottom: 3 }}>
                    {skillpart ?? repopart}
                  </div>
                  {/* repo + installs + link row */}
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <span style={{ fontFamily: "var(--font-sans)", fontSize: 11, color: "var(--text-dim)" }}>{repopart}</span>
                    <span style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}>{r.installs}</span>
                    {r.url && (
                      <a href={r.url} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: "var(--accent)", textDecoration: "none" }}>
                        skills.sh ↗
                      </a>
                    )}
                  </div>
                </div>
                <ConfigButton
                  size="small"
                  onClick={() => !isInstalled && !isInstalling && void install(r)}
                  disabled={isInstalled || isInstalling || installing !== null}
                  style={{
                    flexShrink: 0,
                    background: isInstalled ? "rgba(34,197,94,0.1)" : "none",
                    color: isInstalled ? "#16a34a" : isInstalling ? "var(--accent)" : "var(--text-muted)",
                  }}
                >
                  {isInstalled ? `✓ ${t("i18n.installed")}` : isInstalling ? t("i18n.installing") : t("i18n.install")}
                </ConfigButton>
              </div>
            );
          })}
        </div>
      ) : (
        !searchError &&
        !searching && (
          <div style={{ fontSize: 13, color: "var(--text-dim)", lineHeight: 1.8 }}>
            {t("skills2.searchBefore")}{" "}
            <a href="https://skills.sh" target="_blank" rel="noreferrer" style={{ color: "var(--accent)", textDecoration: "none" }}>
              skills.sh
            </a>
            {t("skills2.searchAfter")}
          </div>
        )
      )}
    </ConfigDetailStack>
  );
}

export function SkillsConfig({
  onClose,
  embedded = false,
}: {
  onClose?: () => void;
  embedded?: boolean;
}) {
  const { t } = useI18n();
  const close = onClose ?? (() => {});
  const [skills, setSkills] = useState<Skill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(() => getLastSettingsSelection("skills", SELECTION_SCOPE));
  const [toggling, setToggling] = useState<Set<string>>(new Set());
  const [saveError, setSaveError] = useState<string | null>(null);
  const [addMode, setAddMode] = useState(false);
  /** 正在新建：表单初值（手写是空的，导入的 .md 带内容）；key 让每次导入都重置表单。 */
  const [creating, setCreating] = useState<{ key: number; initial: SkillForm } | null>(null);

  /** quiet：保存、安装后静默刷新，不让列表闪成“加载中”。 */
  const loadSkills = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    setError(null);
    try {
      const { skills: list } = await extensionsApi.skills();
      setSkills(list);
      setSelected((current) => {
        if (current && list.some((skill) => skill.name === current)) return current;
        const initialSkill = list.find((skill) => skill.enabled) ?? list[0];
        return initialSkill?.name ?? null;
      });
    } catch (e) {
      setError(failureText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  useEffect(() => {
    if (selected) setLastSettingsSelection("skills", selected, SELECTION_SCOPE);
  }, [selected]);

  const toggle = useCallback(async (skill: Skill) => {
    setToggling((s) => new Set(s).add(skill.name));
    setSaveError(null);
    try {
      const detail = await extensionsApi.setSkillEnabled(skill.name, { enabled: !skill.enabled });
      setSkills((prev) => prev.map((s) => (s.name === detail.name ? { ...s, ...detail } : s)));
    } catch (e) {
      setSaveError(failureText(e));
    } finally {
      setToggling((s) => {
        const n = new Set(s);
        n.delete(skill.name);
        return n;
      });
    }
  }, []);

  const remove = useCallback(async (skill: Skill) => {
    if (!window.confirm(t("skills2.deleteConfirm", { name: skill.name }))) return;
    setSaveError(null);
    try {
      await extensionsApi.deleteSkill(skill.name);
      setSkills((prev) => prev.filter((s) => s.name !== skill.name));
      setSelected((current) => (current === skill.name ? null : current));
    } catch (e) {
      setSaveError(failureText(e));
    }
  }, [t]);

  const onSaved = useCallback((saved: Skill) => {
    setSkills((prev) => [...prev.filter((s) => s.name !== saved.name), saved].sort((a, b) => a.name.localeCompare(b.name)));
    setSelected(saved.name);
    setCreating(null);
    setAddMode(false);
    // 重新拉一次，拿到最新的超预算标记。
    void loadSkills(true);
  }, [loadSkills]);

  const selectedSkill = skills.find((s) => s.name === selected) ?? null;
  const truncatedCount = skills.filter((skill) => skill.truncated).length;

  const detail = addMode ? (
    <AddSkillPanel
      installedNames={new Set(skills.map((skill) => skill.name))}
      onInstalled={() => void loadSkills(true)}
      onCreate={(initial) => {
        setAddMode(false);
        setCreating((current) => ({ key: (current?.key ?? 0) + 1, initial }));
      }}
    />
  ) : creating ? (
    <ConfigDetailStack>
      <ConfigDetailTitle>{t("i18n.addSkill")}</ConfigDetailTitle>
      <SkillEditor
        key={creating.key}
        editingName={null}
        initial={creating.initial}
        onSaved={onSaved}
        onCancel={() => {
          setCreating(null);
          setAddMode(true);
        }}
      />
    </ConfigDetailStack>
  ) : loading ? null : selectedSkill ? (
    <SkillDetail
      key={selectedSkill.name}
      skill={selectedSkill}
      onToggle={(skill) => void toggle(skill)}
      toggling={toggling.has(selectedSkill.name)}
      saveError={saveError}
      onSaved={onSaved}
      onDelete={(skill) => void remove(skill)}
    />
  ) : (
    <ConfigEmptyState>{t("i18n.selectSkill")}</ConfigEmptyState>
  );

  return (
    <ConfigPanelShell embedded={embedded} title={t("common.skills")} closeLabel={t("i18n.close")} onClose={close}>
      {/* Body */}
      <ConfigSplitView>
        {/* Left: skill list */}
        <ConfigSidebar>
          <ConfigSidebarList>
            {loading ? (
              <div className="config-sidebar-message">{t("i18n.loading")}</div>
            ) : error ? (
              <div className="config-sidebar-message is-error">{error}</div>
            ) : skills.length === 0 ? (
              <div className="config-sidebar-message is-empty">{t("i18n.noSkills")}</div>
            ) : (
              <div className="config-sidebar-group">
                {orderSkillsByDormancy(skills).map((skill) => (
                  <ConfigSidebarItem
                    key={skill.name}
                    active={!addMode && !creating && selected === skill.name}
                    onClick={() => {
                      setSelected(skill.name);
                      setAddMode(false);
                      setCreating(null);
                      setSaveError(null);
                    }}
                  >
                    <ConfigStatusDot active={skill.enabled} />
                    <ConfigSidebarText className={`is-grow${skill.enabled ? "" : " is-muted"}`}>
                      {skill.name}
                    </ConfigSidebarText>
                    {skill.truncated && (
                      <span title={t("skills2.truncated")} className="skill-update-indicator">!</span>
                    )}
                  </ConfigSidebarItem>
                ))}
              </div>
            )}
          </ConfigSidebarList>
          {/* Add skill button */}
          <ConfigListAction
            onClick={() => {
              setCreating(null);
              setAddMode(true);
            }}
            active={addMode || creating !== null}
          >
            {t("i18n.addSkill")}
          </ConfigListAction>
        </ConfigSidebar>

        {/* Right: detail or add panel */}
        <ConfigDetail>
          <ConfigDetailStack className="is-fill">{detail}</ConfigDetailStack>
        </ConfigDetail>
      </ConfigSplitView>

      {/* Footer */}
      <ConfigFooter
        status={
          truncatedCount > 0 && (
            <span style={{ fontSize: 12, color: "#d97706" }}>
              {t("skills2.truncatedCount", { count: truncatedCount })}
            </span>
          )
        }
      >
        {!embedded && <ConfigButton onClick={close}>{t("i18n.close")}</ConfigButton>}
      </ConfigFooter>
    </ConfigPanelShell>
  );
}
