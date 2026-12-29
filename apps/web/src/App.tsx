import { useCallback, useEffect, useState } from "react";
import type { PublicUser } from "@lcr/shared";
import { ApiFailure, api } from "./api.ts";
import { AuthPage } from "./auth/AuthPage.tsx";
import { AdminPage } from "./AdminPage.tsx";
import { authErrorText, authText } from "./auth/auth-text.ts";
import { AppShell } from "./components/AppShell";
import { I18nProvider, useI18n } from "./hooks/useI18n";
import { AUTH_PATHS, currentDestination, loginPathFor } from "./lib/login-destination.ts";

type Session =
  | { status: "loading" }
  | { status: "anonymous" }
  | { status: "offline" }
  | { status: "signed-in"; user: PublicUser };

// 页面只有两类：/login、/register，以及登录后的其余路径。没必要引入路由库。
// 登录页和对话界面共用一个翻译上下文，登录页选的语言登录后沿用。
export function App() {
  return (
    <I18nProvider>
      <AppContent />
    </I18nProvider>
  );
}

function AppContent() {
  const [session, setSession] = useState<Session>({ status: "loading" });
  const { locale } = useI18n();
  const text = authText(locale);

  const checkSession = useCallback(() => {
    setSession({ status: "loading" });
    api.me().then(
      ({ user }) => setSession({ status: "signed-in", user }),
      (error) => setSession(error instanceof ApiFailure && error.status === 401 ? { status: "anonymous" } : { status: "offline" }),
    );
  }, []);

  useEffect(checkSession, [checkSession]);

  // 登录状态变化后修正地址栏：未登录去登录页并记下原地址，登录后回到原地址。
  useEffect(() => {
    const { pathname, search } = window.location;
    if (session.status === "anonymous" && !AUTH_PATHS.has(pathname)) {
      window.history.replaceState(null, "", loginPathFor(pathname, search));
    } else if (session.status === "signed-in" && AUTH_PATHS.has(pathname)) {
      const destination = currentDestination();
      // 管理后台是另一个应用，要整页跳过去。
      if (destination === "/admin" || destination.startsWith("/admin/")) window.location.replace(destination);
      else window.history.replaceState(null, "", destination);
    }
  }, [session.status]);

  switch (session.status) {
    case "loading":
      return (
        <main className="auth-page">
          <p className="auth-loading" role="status">{text.loading}</p>
        </main>
      );
    case "offline":
      return (
        <main className="auth-page">
          <div className="auth-shell auth-notice">
            <p role="alert">{authErrorText(locale, "network_error")}</p>
            <button type="button" className="btn-secondary" onClick={checkSession}>{text.retry}</button>
          </div>
        </main>
      );
    case "anonymous":
      return (
        <AuthPage
          initialMode={window.location.pathname === "/register" ? "register" : "login"}
          onSignedIn={(user) => setSession({ status: "signed-in", user })}
        />
      );
    case "signed-in":
      return window.location.pathname === "/admin" || window.location.pathname.startsWith("/admin/")
        ? <AdminPage user={session.user} onSignedOut={() => setSession({ status: "anonymous" })} />
        : <AppShell user={session.user} onSignedOut={() => setSession({ status: "anonymous" })} />;
  }
}
