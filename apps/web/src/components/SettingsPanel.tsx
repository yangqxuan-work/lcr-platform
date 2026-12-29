"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { PublicUser } from "@lcr/shared";
import { api } from "@/api";
import { useI18n } from "@/hooks/useI18n";
import { useTheme, type ThemePreference } from "@/hooks/useTheme";
import {
  setLastSettingsSection,
  type SettingsSection,
} from "@/lib/settings-navigation";
import { FeedbackPage } from "@/pages/FeedbackPage";
import { feedbackApi } from "@/lib/feedback-api";
import { ModelsPage } from "@/pages/ModelsPage";
import { ReportsPage } from "@/pages/ReportsPage";
import { SkillsPage } from "@/pages/SkillsPage";
import { WechatSettings } from "@/components/WechatSettings";

interface Props {
  user: PublicUser;
  initialSection: SettingsSection;
  onClose: () => void;
  /** 我的 Key 保存/删除后调用，让外面重新加载模型列表。 */
  onModelsChanged: () => void;
  /** 我的报告里点开文件：用 AppShell 的「打开文件标签页」逻辑打开。 */
  onOpenFile: (filePath: string) => void;
  /** 退出登录（调 api.logout() 后由外面跳回登录页）。 */
  onSignedOut: () => void;
  /** 常规 → 引导：关掉设置，重新打开快速开始引导。 */
  onOpenTour: () => void;
}

export function SettingsSectionIcon({ section, size = 16, strokeWidth = 1.8 }: { section: SettingsSection; size?: number; strokeWidth?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    className: "settings-section-icon",
  };

  if (section === "general") return <svg {...common}><path d="M20 7h-9M14 17H5" /><circle cx="7" cy="7" r="3" /><circle cx="17" cy="17" r="3" /></svg>;
  if (section === "models") return <svg {...common}><rect x="4" y="4" width="16" height="16" rx="2" /><path d="M9 9h6v6H9zM9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2" /></svg>;
  if (section === "skills") return <svg {...common}><path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z" /><path d="M19 17v4M17 19h4" /></svg>;
  if (section === "feedback") return <svg {...common}><path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" /></svg>;
  if (section === "wechat") return <svg {...common}><path d="M9 4C5.1 4 2 6.6 2 9.8c0 1.8 1 3.4 2.6 4.4L4 16.5l2.5-1.3c.8.2 1.6.3 2.5.3.3 0 .5 0 .8-.1-.2-.5-.3-1-.3-1.6 0-3 2.8-5.4 6.2-5.4h.5C15.6 5.6 12.6 4 9 4Z" /><path d="M22 14.4c0-2.5-2.4-4.4-5.3-4.4s-5.3 1.9-5.3 4.4 2.4 4.4 5.3 4.4c.7 0 1.4-.1 2-.3l2 1-.5-1.9c1.1-.8 1.8-1.9 1.8-3.2Z" /></svg>;
  return <svg {...common}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path d="M14 2v6h6" /></svg>;
}

const iconProps = (size: number, strokeWidth: number) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
});

export function SettingsGearIcon({ size = 16, strokeWidth = 1.8 }: { size?: number; strokeWidth?: number }) {
  return (
    <svg {...iconProps(size, strokeWidth)}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  );
}

export function AccountIcon({ size = 16, strokeWidth = 1.8 }: { size?: number; strokeWidth?: number }) {
  return (
    <svg {...iconProps(size, strokeWidth)}>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </svg>
  );
}

function ThemeIcon({ preference }: { preference: ThemePreference }) {
  if (preference === "light") {
    return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.42-1.41M17.66 6.34l1.41-1.41" /></svg>;
  }
  if (preference === "dark") {
    return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" /></svg>;
  }
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8M12 17v4" /></svg>;
}

function GeneralSettings({ user, onSignedOut, onOpenTour }: { user: PublicUser; onSignedOut: () => void; onOpenTour: () => void }) {
  const { locale, setLocale, supportedLocales, t } = useI18n();
  const { preference, setThemePreference } = useTheme();
  const [signingOut, setSigningOut] = useState(false);
  const themeOptions: { id: ThemePreference; label: string }[] = [
    { id: "light", label: t("settings.themeLight") },
    { id: "dark", label: t("settings.themeDark") },
    { id: "auto", label: t("settings.themeSystem") },
  ];

  // LCR：退出失败也回到登录页，避免一直卡在已登录状态。
  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await api.logout();
    } catch (error) {
      console.error("[lcr] logout failed:", error);
    } finally {
      onSignedOut();
    }
  };

  return (
    <div className="settings-general">
      <h2 className="settings-general-title">{t("settings.general")}</h2>

      <section className="settings-general-section">
        <h3 className="settings-general-heading">{t("settings.appearance")}</h3>
        <div role="radiogroup" aria-label={t("settings.appearance")} className="settings-theme-options">
          {themeOptions.map((option) => {
            const selected = preference === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setThemePreference(option.id)}
                className="settings-theme-option"
              >
                <ThemeIcon preference={option.id} />
                <span className="settings-theme-option-label">{option.label}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-general-section">
        <h3 className="settings-general-heading">{t("common.language")}</h3>
        <div role="radiogroup" aria-label={t("common.language")} className="settings-language-options">
          {supportedLocales.map((plugin) => {
            const selected = locale === plugin.id;
            return (
              <button
                key={plugin.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setLocale(plugin.id as typeof locale)}
                className="settings-language-option"
              >
                <span className="settings-language-radio">
                  {selected && <span className="settings-language-radio-dot" />}
                </span>
                <span className="settings-language-label">{plugin.label}</span>
                <span className="settings-language-code">{plugin.id}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-general-section">
        <h3 className="settings-general-heading">{t("onboarding.settingsHeading")}</h3>
        <p className="settings-general-description">{t("onboarding.settingsDescription")}</p>
        <div>
          <button type="button" className="btn-secondary" onClick={onOpenTour}>{t("onboarding.settingsOpen")}</button>
        </div>
      </section>

      <section className="settings-general-section">
        <h3 className="settings-general-heading">{t("set2.account")}</h3>
        <div className="settings-shell-option" style={{ justifyContent: "space-between" }}>
          <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>{user.displayName}</span>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{user.email}</span>
          </span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => void handleSignOut()}
            disabled={signingOut}
          >
            {signingOut ? t("set2.signingOut") : t("set2.signOut")}
          </button>
        </div>
      </section>
    </div>
  );
}

export function SettingsPanel({ user, initialSection, onClose, onModelsChanged, onOpenFile, onSignedOut, onOpenTour }: Props) {
  const { t } = useI18n();
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [mountedSections, setMountedSections] = useState<ReadonlySet<SettingsSection>>(
    () => new Set([section]),
  );
  // 「反馈」导航项的红点：打开设置面板时拉一次未读数，不轮询。
  const [feedbackUnread, setFeedbackUnread] = useState(0);
  const sections: { id: SettingsSection; label: string }[] = [
    { id: "general", label: t("settings.general") },
    { id: "models", label: t("common.models") },
    { id: "skills", label: t("common.skills") },
    { id: "reports", label: t("set2.nav.reports") },
    { id: "wechat", label: t("set2.nav.wechat") },
    { id: "feedback", label: t("set2.nav.feedback") },
  ];

  useEffect(() => setLastSettingsSection(initialSection), [initialSection]);

  useEffect(() => {
    let cancelled = false;
    feedbackApi.myList().then(
      (response) => {
        if (!cancelled) setFeedbackUnread(response.unreadCount);
      },
      () => {
        // 拉不到就先不显示红点，别让设置面板报错。
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const activateSection = (nextSection: SettingsSection) => {
    setMountedSections((current) => new Set(current).add(nextSection));
    setSection(nextSection);
    setLastSettingsSection(nextSection);
  };

  const sectionHost = (id: SettingsSection, content: ReactNode) => mountedSections.has(id) ? (
    <div
      key={id}
      hidden={section !== id}
      className="settings-section-host"
    >
      {content}
    </div>
  ) : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("settings.title")}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      className="settings-dialog-backdrop"
    >
      <div className="settings-dialog-surface">
        <div className="settings-dialog-header">
          <strong className="settings-dialog-title">{t("settings.title")}</strong>
          <select
            aria-label={t("settings.title")}
            value={section}
            onChange={(event) => activateSection(event.target.value as SettingsSection)}
            className="settings-mobile-section-picker"
          >
            {sections.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
          <nav aria-label={t("settings.title")} className="settings-section-tabs">
            {sections.map((item) => {
              const selected = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="settings-section-tab"
                  aria-current={selected ? "page" : undefined}
                  onClick={() => activateSection(item.id)}
                >
                  <SettingsSectionIcon section={item.id} />
                  <span>{item.label}</span>
                  {item.id === "feedback" && feedbackUnread > 0 && (
                    <span className="settings-section-dot" title={t("feedback.unreadTitle")} aria-label={t("feedback.unreadTitle")} />
                  )}
                </button>
              );
            })}
          </nav>
          <button type="button" onClick={onClose} title={t("i18n.close")} aria-label={t("i18n.close")} className="config-close-button settings-dialog-close">×</button>
        </div>

        <main className="settings-dialog-main">
          {sectionHost("general", <GeneralSettings user={user} onSignedOut={onSignedOut} onOpenTour={onOpenTour} />)}
          {sectionHost("models", <ModelsPage onChanged={onModelsChanged} />)}
          {sectionHost("skills", <SkillsPage />)}
          {sectionHost("reports",<ReportsPage onOpenFile={(filePath) => { onOpenFile(filePath); onClose(); }} />)}
          {sectionHost("wechat", <WechatSettings />)}
          {sectionHost("feedback", <FeedbackPage />)}
        </main>
      </div>
    </div>
  );
}