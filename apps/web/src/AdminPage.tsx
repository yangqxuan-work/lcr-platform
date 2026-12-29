import { useEffect, useMemo, useState } from "react";
import type { AdminAuditEvent, AdminInvite, AdminOverview, AdminUser, AuthConfig, PublicUser } from "@lcr/shared";
import { ApiFailure } from "./api.ts";
import { adminApi } from "./admin-api.ts";
import { BrandLogo } from "./BrandMark.tsx";
import "./styles/admin.css";

const NAV = [
  ["overview", "概览"],
  ["users", "用户"],
  ["invites", "邀请码"],
  ["registration", "注册设置"],
  ["audit", "审计日志"],
] as const;
type Page = (typeof NAV)[number][0];

function pageFromPath(): Page {
  const value = window.location.pathname.split("/")[2] as Page | undefined;
  return NAV.some(([id]) => id === value) ? value! : "overview";
}

function go(page: Page): void {
  const path = page === "overview" ? "/admin" : `/admin/${page}`;
  window.history.pushState({}, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function errorText(error: unknown): string {
  if (error instanceof ApiFailure) {
    const messages: Record<string, string> = {
      forbidden: "当前账号没有管理员权限。",
      unauthenticated: "登录已失效，请重新登录。",
      cannot_change_self: "不能在后台修改自己的账号。",
      invalid_domain: "邮箱域名设置不正确。",
    };
    return messages[error.code] ?? "操作没有完成，请稍后重试。";
  }
  return "操作没有完成，请检查服务是否正常。";
}

function dateTime(value: number | null): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(value);
}

function statusText(status: AdminUser["status"]): string {
  return status === "active" ? "正常" : status === "pending" ? "待审核" : "已停用";
}

function inviteStatus(status: AdminInvite["status"]): string {
  return status === "active" ? "可用" : status === "used_up" ? "已用完" : status === "expired" ? "已过期" : "已作废";
}

function Shell({ user, onSignedOut }: { user: PublicUser; onSignedOut: () => void }) {
  const [page, setPage] = useState<Page>(pageFromPath);
  useEffect(() => {
    const update = () => setPage(pageFromPath());
    window.addEventListener("popstate", update);
    return () => window.removeEventListener("popstate", update);
  }, []);
  useEffect(() => {
    document.title = `${NAV.find(([id]) => id === page)?.[1] ?? "管理后台"} · LCR`;
  }, [page]);
  const navigate = (next: Page) => {
    go(next);
    setPage(next);
  };
  const logout = async () => {
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
    onSignedOut();
    window.history.replaceState({}, "", "/login");
  };
  return (
    <div className="admin-app">
      <aside className="admin-sidebar">
        <div className="admin-brand"><BrandLogo size={34} /><div><strong>LCR</strong><span>管理后台</span></div></div>
        <nav aria-label="后台页面">
          {NAV.map(([id, label]) => <button key={id} type="button" className="admin-nav-item" data-active={page === id || undefined} onClick={() => navigate(id)}>{label}</button>)}
        </nav>
        <div className="admin-sidebar-foot">
          <div><strong>{user.displayName}</strong><span>{user.email}</span></div>
          <button type="button" onClick={() => { window.history.pushState({}, "", "/"); window.location.reload(); }}>回到类案检索</button>
          <button type="button" onClick={logout}>退出登录</button>
        </div>
      </aside>
      <main className="admin-main">
        {page === "overview" && <OverviewPage onNavigate={navigate} />}
        {page === "users" && <UsersPage currentUser={user} />}
        {page === "invites" && <InvitesPage />}
        {page === "registration" && <RegistrationPage />}
        {page === "audit" && <AuditPage />}
      </main>
    </div>
  );
}

function PageHeader({ title, description, action }: { title: string; description: string; action?: React.ReactNode }) {
  return <header className="admin-page-head"><div><h1>{title}</h1><p>{description}</p></div>{action}</header>;
}

function Stat({ label, value, note, tone }: { label: string; value: string | number; note: string; tone?: string }) {
  return <div className="admin-stat" data-tone={tone}><span>{label}</span><strong>{value}</strong><small>{note}</small></div>;
}

function OverviewPage({ onNavigate }: { onNavigate: (page: Page) => void }) {
  const [data, setData] = useState<AdminOverview | null>(null);
  const [error, setError] = useState("");
  const load = () => adminApi.overview().then(setData).catch((e) => setError(errorText(e)));
  useEffect(() => { void load(); }, []);
  if (error) return <ErrorState text={error} onRetry={load} />;
  if (!data) return <Loading />;
  const registration = data.registration.registrationMode === "open" ? (data.registration.requireApproval ? "开放注册，需审核" : "开放注册") : data.registration.registrationMode === "invite" ? "仅限邀请码" : "关闭注册";
  return <>
    <PageHeader title="概览" description="账号、注册和系统状态集中在这里。" action={<button className="admin-button" type="button" onClick={() => onNavigate("users")}>管理用户</button>} />
    <div className="admin-stats"><Stat label="可用账号" value={data.users.active} note={`共 ${data.users.total} 个`} /><Stat label="待审核" value={data.users.pending} note={data.users.pending ? "需要处理" : "没有待处理"} tone={data.users.pending ? "accent" : undefined} /><Stat label="近 7 天登录" value={data.activeUsers7d} note="活跃账号" /><Stat label="24 小时登录失败" value={data.failedLogins24h} note="次" tone={data.failedLogins24h > 20 ? "warn" : undefined} /></div>
    <div className="admin-grid-2">
      <section className="admin-panel"><div className="admin-panel-head"><h2>待审核的注册</h2><button className="admin-link" type="button" onClick={() => onNavigate("users")}>查看用户</button></div>{data.pendingUsers.length === 0 ? <p className="admin-empty">当前没有待审核账号。</p> : <div className="admin-pending-list">{data.pendingUsers.map((user) => <PendingRow key={user.id} user={user} onDone={load} />)}</div>}</section>
      <section className="admin-panel"><div className="admin-panel-head"><h2>注册方式</h2><button className="admin-link" type="button" onClick={() => onNavigate("registration")}>修改设置</button></div><strong className="admin-fact">{registration}</strong><p className="admin-muted">{data.registration.allowedEmailDomains.length ? `限制域名：${data.registration.allowedEmailDomains.map((d) => `@${d}`).join("、")}` : "不限制邮箱域名"}</p><button className="admin-button admin-button-secondary" type="button" onClick={() => onNavigate("invites")}>生成邀请码</button></section>
    </div>
    <section className="admin-panel"><div className="admin-panel-head"><h2>最近动态</h2><button className="admin-link" type="button" onClick={() => onNavigate("audit")}>全部审计</button></div><AuditList events={data.recentEvents} compact /></section>
  </>;
}

function PendingRow({ user, onDone }: { user: AdminUser; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const approve = async () => { setBusy(true); try { await adminApi.setStatus(user.id, "active"); onDone(); } catch { setBusy(false); } };
  return <div className="admin-pending-row"><div><strong>{user.displayName}</strong><span>{user.email}</span></div><button className="admin-button" type="button" onClick={approve} disabled={busy}>{busy ? "处理中…" : "通过"}</button></div>;
}

function UsersPage({ currentUser }: { currentUser: PublicUser }) {
  const [users, setUsers] = useState<AdminUser[]>([]); const [error, setError] = useState(""); const [query, setQuery] = useState(""); const [secret, setSecret] = useState("");
  const load = () => adminApi.users().then((data) => setUsers(data.users)).catch((e) => setError(errorText(e)));
  useEffect(() => { void load(); }, []);
  const shown = useMemo(() => users.filter((u) => `${u.displayName} ${u.email}`.toLowerCase().includes(query.toLowerCase())), [users, query]);
  const update = async (action: () => Promise<unknown>) => { setError(""); try { await action(); await load(); } catch (e) { setError(errorText(e)); } };
  if (error && !users.length) return <ErrorState text={error} onRetry={load} />;
  return <><PageHeader title="用户" description="审核注册、管理账号状态和管理员角色。" action={<input className="admin-search" placeholder="搜索姓名或邮箱" value={query} onChange={(e) => setQuery(e.target.value)} />} />{error && <p className="admin-error">{error}</p>}{secret && <div className="admin-secret"><strong>临时密码，只显示这一次</strong><code>{secret}</code><button type="button" onClick={() => navigator.clipboard?.writeText(secret)}>复制</button></div>}<section className="admin-panel admin-table-wrap"><table className="admin-table"><thead><tr><th>用户</th><th>状态</th><th>角色</th><th>最近登录</th><th>操作</th></tr></thead><tbody>{shown.map((user) => <tr key={user.id}><td><strong>{user.displayName}</strong><span>{user.email}</span></td><td><span className={`admin-badge admin-badge-${user.status}`}>{statusText(user.status)}</span></td><td>{user.role === "admin" ? "管理员" : "用户"}</td><td>{dateTime(user.lastLoginAt)}</td><td><div className="admin-row-actions">{user.status === "pending" && <button type="button" onClick={() => update(() => adminApi.setStatus(user.id, "active"))}>通过</button>}{user.id !== currentUser.id && <button type="button" onClick={() => update(() => adminApi.setStatus(user.id, user.status === "disabled" ? "active" : "disabled"))}>{user.status === "disabled" ? "启用" : "停用"}</button>}{user.id !== currentUser.id && <button type="button" onClick={() => update(async () => { if (!window.confirm(`确定重置 ${user.displayName} 的密码吗？`)) return; const result = await adminApi.resetPassword(user.id); setSecret(result.temporaryPassword); })}>重置密码</button>}</div></td></tr>)}</tbody></table></section></>;
}

function InvitesPage() {
  const [invites, setInvites] = useState<AdminInvite[]>([]); const [error, setError] = useState(""); const [code, setCode] = useState(""); const [note, setNote] = useState("");
  const load = () => adminApi.invites().then((data) => setInvites(data.invites)).catch((e) => setError(errorText(e)));
  useEffect(() => { void load(); }, []);
  const create = async () => { try { const result = await adminApi.createInvite({ note, maxUses: 1, expiresInDays: 7 }); setCode(result.code); setNote(""); await load(); } catch (e) { setError(errorText(e)); } };
  return <><PageHeader title="邀请码" description="为新成员生成一次性或限次数的访问入口。" action={<button className="admin-button" type="button" onClick={create}>生成 7 天邀请码</button>} />{error && <p className="admin-error">{error}</p>}{code && <div className="admin-secret"><strong>邀请码，只显示这一次</strong><code>{code}</code><button type="button" onClick={() => navigator.clipboard?.writeText(code)}>复制</button></div>}<section className="admin-panel"><label className="admin-label">备注<input className="admin-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：研究团队试用" /></label></section><section className="admin-panel admin-table-wrap"><table className="admin-table"><thead><tr><th>备注</th><th>状态</th><th>使用情况</th><th>有效期</th><th>操作</th></tr></thead><tbody>{invites.map((invite) => <tr key={invite.id}><td>{invite.note || "无备注"}</td><td>{inviteStatus(invite.status)}</td><td>{invite.usedCount} / {invite.maxUses}</td><td>{dateTime(invite.expiresAt)}</td><td>{invite.status === "active" && <button type="button" onClick={async () => { await adminApi.revokeInvite(invite.id); load(); }}>作废</button>}</td></tr>)}</tbody></table></section></>;
}

function RegistrationPage() {
  const [settings, setSettings] = useState<AuthConfig | null>(null); const [domains, setDomains] = useState(""); const [error, setError] = useState(""); const [saved, setSaved] = useState(false);
  useEffect(() => { adminApi.registration().then((result) => { setSettings(result.settings); setDomains(result.settings.allowedEmailDomains.join("\n")); }).catch((e) => setError(errorText(e))); }, []);
  if (!settings) return error ? <ErrorState text={error} onRetry={() => window.location.reload()} /> : <Loading />;
  const save = async () => { try { const next = { ...settings, allowedEmailDomains: domains.split(/\s+/).map((x) => x.replace(/^@/, "")).filter(Boolean) }; const result = await adminApi.saveRegistration(next); setSettings(result.settings); setSaved(true); setTimeout(() => setSaved(false), 1800); } catch (e) { setError(errorText(e)); } };
  return <><PageHeader title="注册设置" description="把注册规则讲清楚，管理员可以随时调整。" action={<button className="admin-button" type="button" onClick={save}>保存设置</button>} />{saved && <p className="admin-success">已保存。</p>}{error && <p className="admin-error">{error}</p>}<section className="admin-panel admin-form-grid"><label className="admin-label">注册方式<select className="admin-input" value={settings.registrationMode} onChange={(e) => setSettings({ ...settings, registrationMode: e.target.value as AuthConfig["registrationMode"] })}><option value="open">开放注册</option><option value="invite">仅限邀请码</option><option value="closed">关闭注册</option></select></label><label className="admin-check"><input type="checkbox" checked={settings.requireApproval} onChange={(e) => setSettings({ ...settings, requireApproval: e.target.checked })} /> 自助注册需要管理员审核</label><label className="admin-label admin-span-2">允许的邮箱域名<textarea className="admin-input" rows={5} value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="每行一个域名，留空表示不限制" /></label></section></>;
}

function AuditPage() {
  const [events, setEvents] = useState<AdminAuditEvent[]>([]); const [error, setError] = useState(""); const load = () => adminApi.audit({ limit: 80 }).then((data) => setEvents(data.events)).catch((e) => setError(errorText(e))); useEffect(() => { void load(); }, []);
  return <><PageHeader title="审计日志" description="查看账号、注册、权限和后台操作记录。" />{error ? <ErrorState text={error} onRetry={load} /> : <section className="admin-panel"><AuditList events={events} /></section>}</>;
}

function AuditList({ events, compact = false }: { events: AdminAuditEvent[]; compact?: boolean }) {
  if (!events.length) return <p className="admin-empty">暂无记录。</p>;
  return <div className="admin-audit-list">{events.slice(0, compact ? 8 : events.length).map((event) => <div className="admin-audit-row" key={event.id}><span className="admin-audit-dot" /><div><strong>{event.type}</strong><p>{event.user?.displayName || event.actor?.displayName || "系统"} · {dateTime(event.at)}</p></div></div>)}</div>;
}

function Loading() { return <p className="admin-loading">正在加载…</p>; }
function ErrorState({ text, onRetry }: { text: string; onRetry: () => void }) { return <div className="admin-error-state"><p>{text}</p><button className="admin-button" type="button" onClick={onRetry}>重试</button></div>; }

export function AdminPage({ user, onSignedOut }: { user: PublicUser; onSignedOut: () => void }) {
  if (user.role !== "admin") return <div className="admin-error-state"><h1>没有管理员权限</h1><p>当前账号没有进入管理后台的权限。</p><button className="admin-button" type="button" onClick={() => { window.history.replaceState({}, "", "/"); window.location.reload(); }}>回到类案检索</button></div>;
  return <Shell user={user} onSignedOut={onSignedOut} />;
}
