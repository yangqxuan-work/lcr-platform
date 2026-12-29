import { BrandLogo } from "../BrandMark.tsx";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { AuthConfig, PublicUser } from "@lcr/shared";
import { api } from "../api.ts";
import { useI18n } from "../hooks/useI18n";
import type { Locale } from "@/lib/i18n/types";
import { AuthIllustration } from "./AuthIllustration.tsx";
import { authText } from "./auth-text.ts";
import { CheckCircleIcon } from "./icons.tsx";
import { LoginForm } from "./LoginForm.tsx";
import { RegisterForm } from "./RegisterForm.tsx";

export type AuthMode = "login" | "register";

// 回来登录的人比新注册的多，登录排前面；默认选中的按地址栏。
const MODES: AuthMode[] = ["login", "register"];
const MODE_PATH: Record<AuthMode, string> = { login: "/login", register: "/register" };
const LANGUAGES: { id: Locale; label: string }[] = [
  { id: "zh-CN", label: "简体" },
  { id: "en", label: "EN" },
  { id: "zh-TW", label: "繁體" },
];

interface AuthPageProps {
  initialMode: AuthMode;
  onSignedIn: (user: PublicUser) => void;
}

function PendingNotice({ user, onBack }: { user: PublicUser; onBack: () => void }) {
  const text = authText(useI18n().locale);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => headingRef.current?.focus(), []);
  return (
    <div className="auth-notice" role="status">
      <CheckCircleIcon />
      <h2 ref={headingRef} tabIndex={-1}>{text.pendingTitle}</h2>
      <p>{text.pendingBody(user.email)}</p>
      <button type="button" className="btn-secondary" onClick={onBack}>{text.backToLogin}</button>
    </div>
  );
}

function LanguageSwitch() {
  const { locale, setLocale } = useI18n();
  const text = authText(locale);
  return (
    <div className="auth-lang" role="group" aria-label={text.language}>
      {LANGUAGES.map((item) => (
        <button
          key={item.id}
          type="button"
          lang={item.id}
          aria-pressed={locale === item.id}
          onClick={() => setLocale(item.id)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

export function AuthPage({ initialMode, onSignedIn }: AuthPageProps) {
  const { locale } = useI18n();
  const text = authText(locale);
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [email, setEmail] = useState("");
  const [pendingUser, setPendingUser] = useState<PublicUser | null>(null);
  const tabRefs = useRef<Record<AuthMode, HTMLButtonElement | null>>({ login: null, register: null });

  // 注册规则拿不到时只显示登录；登录本身不依赖它。
  useEffect(() => {
    let cancelled = false;
    api.config().then((value) => !cancelled && setConfig(value), () => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const canRegister = config !== null && config.registrationMode !== "closed";
  const activeMode: AuthMode = canRegister ? mode : "login";
  const modeLabel: Record<AuthMode, string> = { login: text.tabLogin, register: text.tabRegister };
  const title = activeMode === "login" ? text.titleLogin : text.titleRegister;

  // 地址栏跟着当前标签走，刷新后停在同一页；?next= 保留。
  useEffect(() => {
    document.title = `${title} · ${text.appName}`;
    if (config && window.location.pathname !== MODE_PATH[activeMode]) {
      window.history.replaceState(null, "", MODE_PATH[activeMode] + window.location.search);
    }
  }, [activeMode, config, title]);

  const switchTo = (next: AuthMode, focus = false) => {
    setMode(next);
    if (focus) tabRefs.current[next]?.focus();
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = MODES.indexOf(activeMode);
    const next =
      event.key === "ArrowRight" ? MODES[(index + 1) % MODES.length]
        : event.key === "ArrowLeft" ? MODES[(index + MODES.length - 1) % MODES.length]
          : event.key === "Home" ? MODES[0]
            : event.key === "End" ? MODES[MODES.length - 1]
              : null;
    if (!next) return;
    event.preventDefault();
    switchTo(next, true);
  };

  const backToLogin = () => {
    setPendingUser(null);
    setMode("login");
  };

  return (
    <div className="auth-stage">
      <div className="auth-card-shell">
        <main className="auth-pane">
          <LanguageSwitch />
          <div className="auth-column">
            <header className="auth-title">
              <BrandLogo size={48} />
              <p>{text.subtitle}</p>
            </header>

            {pendingUser ? (
              <PendingNotice user={pendingUser} onBack={backToLogin} />
            ) : (
              <>
                {canRegister && (
                  <div className="auth-tabs" role="tablist" aria-label={text.tabsLabel} onKeyDown={onTabKeyDown}>
                    {MODES.map((value) => (
                      <button
                        key={value}
                        ref={(element) => {
                          tabRefs.current[value] = element;
                        }}
                        type="button"
                        role="tab"
                        id={`auth-tab-${value}`}
                        className="auth-tab"
                        aria-selected={activeMode === value}
                        aria-controls="auth-panel"
                        tabIndex={activeMode === value ? 0 : -1}
                        onClick={() => switchTo(value)}
                      >
                        {modeLabel[value]}
                      </button>
                    ))}
                  </div>
                )}
                <div
                  id="auth-panel"
                  role={canRegister ? "tabpanel" : undefined}
                  aria-labelledby={canRegister ? `auth-tab-${activeMode}` : undefined}
                >
                  {activeMode === "register" && config ? (
                    <RegisterForm
                      config={config}
                      email={email}
                      onEmailChange={setEmail}
                      onSignedIn={onSignedIn}
                      onPending={setPendingUser}
                    />
                  ) : (
                    <LoginForm email={email} onEmailChange={setEmail} onSignedIn={onSignedIn} />
                  )}
                </div>
              </>
            )}

            {config?.registrationMode === "closed" && <p className="auth-footnote">{text.closedFootnote}</p>}
          </div>
        </main>
        <AuthIllustration />
      </div>
    </div>
  );
}
