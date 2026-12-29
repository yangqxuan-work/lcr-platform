import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildApp } from "../src/app.ts";
import { hashPassword } from "../src/auth/crypto.ts";
import { SESSION_COOKIE } from "../src/auth/routes.ts";
import { insertUser, saveRegistrationSettings } from "../src/auth/store.ts";
import { loadConfig, type ServerConfig } from "../src/config.ts";
import { openDatabase, type Database } from "../src/db.ts";

const PASSWORD = "correct-horse-battery";
const ORIGIN = "http://localhost";

const opened: { app: FastifyInstance; db: Database }[] = [];
after(async () => {
  for (const { app, db } of opened) {
    await app.close();
    db.close();
  }
});

async function setup(config: Partial<ServerConfig> = {}) {
  const db = openDatabase(":memory:");
  const app = await buildApp({
    db,
    config: { ...loadConfig({}), webDistDir: "/nonexistent", adminDistDir: "/nonexistent", ...config },
  });
  opened.push({ app, db });
  return { app, db };
}

function call(app: FastifyInstance, options: InjectOptions & { cookie?: string }) {
  const { cookie, headers, ...rest } = options;
  return app.inject({
    ...rest,
    headers: { origin: ORIGIN, ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...headers },
  });
}

async function addUser(db: Database, email: string, options: { role?: "admin" | "user"; status?: "active" | "pending" | "disabled" } = {}) {
  return insertUser(db, {
    email,
    displayName: email.split("@")[0],
    passwordHash: await hashPassword(PASSWORD),
    role: options.role ?? "user",
    status: options.status ?? "active",
  });
}

async function login(app: FastifyInstance, email: string, password = PASSWORD): Promise<string> {
  const response = await call(app, { method: "POST", url: "/api/auth/login", payload: { email, password } });
  assert.equal(response.statusCode, 200, response.body);
  return response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)!.value;
}

/** 建好一个管理员并登录，返回它的会话。 */
async function adminSession() {
  const { app, db } = await setup();
  const admin = await addUser(db, "admin@example.com", { role: "admin" });
  const cookie = await login(app, admin.email);
  const get = (url: string) => call(app, { method: "GET", url, cookie });
  const post = (url: string, payload?: object) => call(app, { method: "POST", url, payload: payload ?? {}, cookie });
  const put = (url: string, payload: object) => call(app, { method: "PUT", url, payload, cookie });
  return { app, db, admin, cookie, get, post, put };
}

describe("权限", () => {
  test("未登录 401，普通用户 403", async () => {
    const { app, db } = await setup();
    assert.equal((await call(app, { method: "GET", url: "/api/admin/users" })).statusCode, 401);
    await addUser(db, "sales@example.com");
    const cookie = await login(app, "sales@example.com");
    for (const url of ["/api/admin/overview", "/api/admin/users", "/api/admin/invites", "/api/admin/audit"]) {
      const response = await call(app, { method: "GET", url, cookie });
      assert.equal(response.statusCode, 403, url);
      assert.deepEqual(response.json(), { error: "forbidden" });
    }
    const write = await call(app, { method: "POST", url: "/api/admin/invites", payload: { maxUses: 1, expiresInDays: 7 }, cookie });
    assert.equal(write.statusCode, 403);
  });

  test("被降级的管理员立刻失去后台权限", async () => {
    const { app, db, post } = await adminSession();
    const other = await addUser(db, "other@example.com", { role: "admin" });
    const otherCookie = await login(app, other.email);
    assert.equal((await call(app, { method: "GET", url: "/api/admin/users", cookie: otherCookie })).statusCode, 200);
    assert.equal((await post(`/api/admin/users/${other.id}/role`, { role: "user" })).json().user.role, "user");
    assert.equal((await call(app, { method: "GET", url: "/api/admin/users", cookie: otherCookie })).statusCode, 403);
  });
});

describe("邀请码", () => {
  test("生成后明文只返回一次，可以用来注册，作废后失效", async () => {
    const { app, admin, get, post } = await adminSession();
    const created = await post("/api/admin/invites", { note: "  华东销售  ", maxUses: 2, expiresInDays: 7 });
    assert.equal(created.statusCode, 201);
    const { invite, code } = created.json();
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(invite.note, "华东销售");
    assert.equal(invite.status, "active");
    assert.deepEqual(invite.createdBy, { id: admin.id, displayName: "admin" });

    const listed = await get("/api/admin/invites");
    assert.ok(!listed.body.includes(code), "列表里不应出现明文");
    assert.equal(listed.json().invites.length, 1);

    const registered = await call(app, {
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "new@baidu.com", displayName: "新同事", password: PASSWORD, inviteCode: code.toLowerCase() },
    });
    assert.equal(registered.statusCode, 201);
    assert.equal(registered.json().user.status, "active");
    const used = (await get("/api/admin/invites")).json().invites[0];
    assert.equal(used.usedCount, 1);
    assert.deepEqual(used.usedBy.map((user: { email: string }) => user.email), ["new@baidu.com"]);
    const users = (await get("/api/admin/users")).json().users;
    assert.equal(users.find((user: { email: string }) => user.email === "new@baidu.com").inviteNote, "华东销售");

    const revoked = await post(`/api/admin/invites/${invite.id}/revoke`);
    assert.equal(revoked.json().invite.status, "revoked");
    const again = await call(app, {
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "late@baidu.com", displayName: "晚来的", password: PASSWORD, inviteCode: code },
    });
    assert.equal(again.json().error, "invite_invalid");

    const audit = await get("/api/admin/audit?category=admin");
    assert.deepEqual(audit.json().events.map((event: { type: string }) => event.type), ["admin.revoke_invite", "admin.create_invite"]);
    assert.ok(!audit.body.includes(code), "审计里不应出现明文");
  });

  test("参数越界或带控制字符时拒绝", async () => {
    const { post } = await adminSession();
    assert.equal((await post("/api/admin/invites", { maxUses: 0, expiresInDays: 7 })).statusCode, 400);
    assert.equal((await post("/api/admin/invites", { maxUses: 51, expiresInDays: 7 })).statusCode, 400);
    assert.equal((await post("/api/admin/invites", { maxUses: 1, expiresInDays: 91 })).statusCode, 400);
    assert.equal((await post("/api/admin/invites", { maxUses: 1, expiresInDays: 7, note: "x".repeat(61) })).statusCode, 400);
    assert.equal((await post("/api/admin/invites", { maxUses: 1, expiresInDays: 7, note: "a‮b" })).statusCode, 400);
    // 多余字段被丢掉，邀请码只能由后端生成。
    assert.notEqual((await post("/api/admin/invites", { maxUses: 1, expiresInDays: 7, code: "AAAA-AAAA-AAAA" })).json().code, "AAAA-AAAA-AAAA");
    assert.equal((await post("/api/admin/invites/inv_missing/revoke")).json().error, "invite_not_found");
  });
});

describe("用户管理", () => {
  test("审核、停用、启用，停用后会话立即失效", async () => {
    const { app, db, get, post } = await adminSession();
    const pending = await addUser(db, "pending@example.com", { status: "pending" });
    const active = await addUser(db, "active@example.com");
    const activeCookie = await login(app, active.email);

    const list = (await get("/api/admin/users")).json().users;
    assert.equal(list[0].email, "pending@example.com", "待审核的排最前");
    assert.equal(list.find((user: { id: string }) => user.id === active.id).activeSessions, 1);
    assert.equal((await get("/api/admin/overview")).json().pendingUsers.length, 1);

    assert.equal((await post(`/api/admin/users/${pending.id}/status`, { status: "active" })).json().user.status, "active");
    await login(app, pending.email);

    assert.equal((await post(`/api/admin/users/${active.id}/status`, { status: "disabled" })).json().user.activeSessions, 0);
    assert.equal((await call(app, { method: "GET", url: "/api/auth/me", cookie: activeCookie })).statusCode, 401);
    assert.equal((await post(`/api/admin/users/${active.id}/status`, { status: "active" })).json().user.status, "active");
    assert.equal((await post(`/api/admin/users/${active.id}/status`, { status: "pending" })).statusCode, 400);

    const types = (await get(`/api/admin/audit?userId=${active.id}&category=admin`)).json().events.map((event: { type: string }) => event.type);
    assert.deepEqual(types, ["admin.enable", "admin.disable"]);
    const approve = (await get(`/api/admin/audit?userId=${pending.id}&category=admin`)).json().events[0];
    assert.equal(approve.type, "admin.approve");
    assert.equal(approve.actor.email, "admin@example.com");
  });

  test("不能在后台改自己", async () => {
    const { admin, post } = await adminSession();
    for (const [url, payload] of [
      [`/api/admin/users/${admin.id}/status`, { status: "disabled" }],
      [`/api/admin/users/${admin.id}/role`, { role: "user" }],
      [`/api/admin/users/${admin.id}/logout`, {}],
      [`/api/admin/users/${admin.id}/password`, {}],
    ] as const) {
      const response = await post(url, payload);
      assert.equal(response.statusCode, 400, url);
      assert.equal(response.json().error, "cannot_change_self");
    }
    assert.equal((await post("/api/admin/users/u_missing/status", { status: "disabled" })).json().error, "user_not_found");
  });

  test("重置密码返回临时密码，旧密码和旧会话都失效", async () => {
    const { app, db, post } = await adminSession();
    const user = await addUser(db, "forgot@example.com");
    const oldCookie = await login(app, user.email);
    const reset = await post(`/api/admin/users/${user.id}/password`);
    const { temporaryPassword } = reset.json();
    assert.equal(typeof temporaryPassword, "string");
    assert.equal((await call(app, { method: "GET", url: "/api/auth/me", cookie: oldCookie })).statusCode, 401);
    const oldLogin = await call(app, { method: "POST", url: "/api/auth/login", payload: { email: user.email, password: PASSWORD } });
    assert.equal(oldLogin.statusCode, 401);
    await login(app, user.email, temporaryPassword);
  });

  test("强制下线删掉对方全部会话", async () => {
    const { app, db, post } = await adminSession();
    const user = await addUser(db, "busy@example.com");
    const cookie = await login(app, user.email);
    assert.equal((await post(`/api/admin/users/${user.id}/logout`)).json().user.activeSessions, 0);
    assert.equal((await call(app, { method: "GET", url: "/api/auth/me", cookie })).statusCode, 401);
  });
});

describe("注册设置", () => {
  test("保存时规范化邮箱域名，非法域名拒绝，登录页立即生效", async () => {
    const { app, put } = await adminSession();
    const saved = await put("/api/admin/registration", {
      registrationMode: "open",
      allowedEmailDomains: [" @Example.COM ", "example.com", "", "corp.example.cn"],
      requireApproval: false,
    });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.json().settings.allowedEmailDomains, ["example.com", "corp.example.cn"]);
    const config = (await call(app, { method: "GET", url: "/api/auth/config" })).json();
    assert.equal(config.registrationMode, "open");
    assert.equal(config.requireApproval, false);

    const bad = await put("/api/admin/registration", { registrationMode: "open", allowedEmailDomains: ["not a domain"], requireApproval: true });
    assert.equal(bad.json().error, "invalid_domain");
    const tooMany = await put("/api/admin/registration", {
      registrationMode: "open",
      allowedEmailDomains: Array.from({ length: 21 }, (_, index) => `d${index}.example.com`),
      requireApproval: true,
    });
    assert.equal(tooMany.statusCode, 400);
    assert.equal((await put("/api/admin/registration", { registrationMode: "anyone", allowedEmailDomains: [], requireApproval: true })).statusCode, 400);

    const emptied = await put("/api/admin/registration", { registrationMode: "open", allowedEmailDomains: [], requireApproval: false });
    assert.deepEqual(emptied.json().settings.allowedEmailDomains, [], "留空就是不限制域名");
    assert.deepEqual((await call(app, { method: "GET", url: "/api/auth/config" })).json().allowedEmailDomains, []);
  });

  test("写请求同样要求同源", async () => {
    const { app, cookie } = await adminSession();
    const response = await app.inject({
      method: "PUT",
      url: "/api/admin/registration",
      payload: { registrationMode: "open", allowedEmailDomains: [], requireApproval: false },
      headers: { origin: "http://evil.example", cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().error, "untrusted_origin");
  });
});

describe("审计和概览", () => {
  test("按 id 倒序分页", async () => {
    const { app, db, get } = await adminSession();
    for (let index = 0; index < 4; index++) await login(app, (await addUser(db, `u${index}@example.com`)).email);
    const first = (await get("/api/admin/audit?limit=3")).json();
    assert.equal(first.events.length, 3);
    assert.equal(first.events[0].user.email, "u3@example.com");
    assert.ok(first.nextBefore);
    const rest = (await get(`/api/admin/audit?limit=3&before=${first.nextBefore}`)).json();
    assert.deepEqual(rest.events.map((event: { user: { email: string } }) => event.user.email), ["u0@example.com", "admin@example.com"]);
    assert.equal(rest.nextBefore, null);
    assert.equal((await get("/api/admin/audit?limit=500")).statusCode, 400);
    assert.equal((await get("/api/admin/audit?category=other")).statusCode, 400);
    for (const category of ["auth", "user", "admin", "cli", "feedback", "mcp"]) {
      assert.equal((await get(`/api/admin/audit?category=${category}`)).statusCode, 200, category);
    }
  });

  test("概览统计", async () => {
    const { db, get } = await adminSession();
    saveRegistrationSettings(db, { registrationMode: "invite", allowedEmailDomains: [], requireApproval: true });
    await addUser(db, "a@example.com", { status: "pending" });
    await addUser(db, "b@example.com", { status: "disabled" });
    const overview = (await get("/api/admin/overview")).json();
    assert.deepEqual(overview.users, { total: 3, active: 1, pending: 1, disabled: 1, admins: 1 });
    assert.equal(overview.activeUsers7d, 1);
    assert.equal(overview.registration.registrationMode, "invite");
    assert.equal(typeof overview.system.nodeVersion, "string");
  });
});

describe("管理后台静态文件", () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-admin-"));
  fs.mkdirSync(path.join(dist, "assets"));
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>LCR 管理后台</title>");
  fs.writeFileSync(path.join(dist, "assets", "admin-abc123.js"), "console.log(1)");
  const web = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-web-"));
  fs.writeFileSync(path.join(web, "index.html"), "<!doctype html><title>LCR</title>");
  after(() => {
    fs.rmSync(dist, { recursive: true, force: true });
    fs.rmSync(web, { recursive: true, force: true });
  });

  test("/admin/ 下的页面路径回落到后台入口，其余回落到销售端", async () => {
    const { app } = await setup({ adminDistDir: dist, webDistDir: web });
    const redirect = await app.inject({ method: "GET", url: "/admin" });
    assert.equal(redirect.statusCode, 302);
    assert.equal(redirect.headers.location, "/admin/");
    for (const url of ["/admin/", "/admin/users", "/admin/invites?x=1"]) {
      const page = await app.inject({ method: "GET", url });
      assert.equal(page.statusCode, 200, url);
      assert.match(page.body, /管理后台/, url);
    }
    assert.match((await app.inject({ method: "GET", url: "/admin/assets/admin-abc123.js" })).headers["cache-control"] as string, /immutable/);
    assert.equal((await app.inject({ method: "GET", url: "/admin/assets/missing.js" })).statusCode, 404);
    const sales = await app.inject({ method: "GET", url: "/login" });
    assert.doesNotMatch(sales.body, /管理后台/);
  });

  test("管理页与用户端共用构建入口时支持直接访问和刷新", async () => {
    const { app } = await setup({ webDistDir: web });
    for (const url of ["/admin", "/admin/", "/admin/users"]) {
      const page = await app.inject({ method: "GET", url });
      assert.equal(page.statusCode, 200, url);
      assert.match(page.body, /<title>LCR<\/title>/);
    }
  });
});
