import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildApp } from "../src/app.ts";
import { hashPassword } from "../src/auth/crypto.ts";
import { SESSION_COOKIE } from "../src/auth/routes.ts";
import { createInvite, findUserByEmail, insertUser, saveRegistrationSettings, setUserStatus } from "../src/auth/store.ts";
import { LoginThrottle } from "../src/auth/throttle.ts";
import { loadConfig, type ServerConfig } from "../src/config.ts";
import { openDatabase, type Database } from "../src/db.ts";

const PASSWORD = "correct-horse-battery";
const ORIGIN = "http://localhost";

interface Harness {
  app: FastifyInstance;
  db: Database;
  config: ServerConfig;
}

const opened: Harness[] = [];
after(async () => {
  for (const { app, db } of opened) {
    await app.close();
    db.close();
  }
});

async function setup(options: { throttle?: LoginThrottle; config?: Partial<ServerConfig> } = {}): Promise<Harness> {
  const db = openDatabase(":memory:");
  const config = { ...loadConfig({}), webDistDir: "/nonexistent", adminDistDir: "/nonexistent", ...options.config };
  const app = await buildApp({ db, config, throttle: options.throttle });
  const harness = { app, db, config };
  opened.push(harness);
  return harness;
}

/** 默认带上同源 Origin；写请求都需要它。 */
function call(app: FastifyInstance, options: InjectOptions & { cookie?: string }) {
  const { cookie, headers, ...rest } = options;
  return app.inject({
    ...rest,
    headers: { origin: ORIGIN, ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...headers },
  });
}

function sessionFrom(response: { cookies: Array<{ name: string; value: string }> }): string | undefined {
  return response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)?.value || undefined;
}

async function addUser(db: Database, email: string, status: "active" | "pending" | "disabled" = "active") {
  return insertUser(db, { email, displayName: "测试", passwordHash: await hashPassword(PASSWORD), role: "user", status });
}

function register(app: FastifyInstance, body: Record<string, unknown>) {
  return call(app, { method: "POST", url: "/api/auth/register", payload: { password: PASSWORD, ...body } });
}

function login(app: FastifyInstance, email: string, password = PASSWORD) {
  return call(app, { method: "POST", url: "/api/auth/login", payload: { email, password } });
}

describe("请求来源检查", () => {
  test("不认识的 Host 一律拒绝", async () => {
    const { app } = await setup();
    const response = await app.inject({ method: "GET", url: "/api/health", headers: { host: "evil.example" } });
    assert.equal(response.statusCode, 403);
    assert.deepEqual(response.json(), { error: "untrusted_origin" });
  });

  test("配置过的主机名可以访问", async () => {
    const { app } = await setup({ config: { allowedHostnames: ["lcr.lan"] } });
    const response = await app.inject({ method: "GET", url: "/api/health", headers: { host: "lcr.lan:30180" } });
    assert.equal(response.statusCode, 200);
  });

  test("写请求缺少 Origin 或跨站都拒绝", async () => {
    const { app } = await setup();
    const missing = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "a@b.cn", password: "x" } });
    assert.equal(missing.statusCode, 403);
    const crossSite = await call(app, {
      method: "POST", url: "/api/auth/login", payload: { email: "a@b.cn", password: "x" }, headers: { origin: "http://evil.example" },
    });
    assert.equal(crossSite.statusCode, 403);
    assert.deepEqual(crossSite.json(), { error: "untrusted_origin" });
  });

  test("接口响应带安全头且不缓存", async () => {
    const { app } = await setup();
    const response = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-frame-options"], "DENY");
    assert.match(String(response.headers["content-security-policy"]), /frame-ancestors 'none'/);
  });
});

describe("登录态", () => {
  test("未登录访问受保护接口返回 401，公开接口照常", async () => {
    const { app } = await setup();
    assert.equal((await app.inject({ method: "GET", url: "/api/auth/me" })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/api/whatever" })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/api/health" })).statusCode, 200);
    const config = await app.inject({ method: "GET", url: "/api/auth/config" });
    assert.deepEqual(config.json(), { registrationMode: "invite", allowedEmailDomains: [], requireApproval: true });
  });

  test("登录、访问、退出", async () => {
    const { app, db } = await setup();
    await addUser(db, "sales@example.com");
    const response = await login(app, "  Sales@Example.com ");
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().user.email, "sales@example.com");
    const setCookie = String(response.headers["set-cookie"]);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    const token = sessionFrom(response)!;

    const me = await call(app, { method: "GET", url: "/api/auth/me", cookie: token });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.displayName, "测试");
    assert.equal(me.json().user.password_hash, undefined);

    const unknown = await call(app, { method: "GET", url: "/api/whatever", cookie: token });
    assert.equal(unknown.statusCode, 404);

    assert.equal((await call(app, { method: "POST", url: "/api/auth/logout", cookie: token })).statusCode, 204);
    assert.equal((await call(app, { method: "GET", url: "/api/auth/me", cookie: token })).statusCode, 401);
  });

  test("快速开始引导每个账号只自动弹一次", async () => {
    const { app, db } = await setup();
    await addUser(db, "first@example.com");
    await addUser(db, "other@example.com");
    const token = sessionFrom(await login(app, "first@example.com"))!;
    const other = sessionFrom(await login(app, "other@example.com"))!;
    assert.equal((await call(app, { method: "GET", url: "/api/me/onboarding" })).statusCode, 401);
    assert.deepEqual((await call(app, { method: "GET", url: "/api/me/onboarding", cookie: token })).json(), { seen: false });
    assert.equal((await call(app, { method: "POST", url: "/api/me/onboarding", cookie: token })).statusCode, 204);
    assert.deepEqual((await call(app, { method: "GET", url: "/api/me/onboarding", cookie: token })).json(), { seen: true });
    assert.deepEqual((await call(app, { method: "GET", url: "/api/me/onboarding", cookie: other })).json(), { seen: false });
  });

  test("停用账号后已有会话立即失效", async () => {
    const { app, db } = await setup();
    const user = await addUser(db, "gone@example.com");
    const token = sessionFrom(await login(app, "gone@example.com"))!;
    setUserStatus(db, user.id, "disabled");
    assert.equal((await call(app, { method: "GET", url: "/api/auth/me", cookie: token })).statusCode, 401);
  });
});

describe("登录失败", () => {
  test("邮箱不存在和密码错误返回同样的错误", async () => {
    const { app, db } = await setup();
    await addUser(db, "sales@example.com");
    const wrong = await login(app, "sales@example.com", "wrong-password-1");
    const missing = await login(app, "nobody@example.com");
    assert.equal(wrong.statusCode, 401);
    assert.deepEqual(wrong.json(), missing.json());
    assert.deepEqual(wrong.json(), { error: "invalid_credentials" });
  });

  test("待审核和已停用只在密码正确时才说明", async () => {
    const { app, db } = await setup();
    await addUser(db, "wait@example.com", "pending");
    await addUser(db, "off@example.com", "disabled");
    assert.deepEqual((await login(app, "wait@example.com", "wrong-password-1")).json(), { error: "invalid_credentials" });
    const pending = await login(app, "wait@example.com");
    assert.equal(pending.statusCode, 403);
    assert.deepEqual(pending.json(), { error: "account_pending" });
    assert.equal(sessionFrom(pending), undefined);
    assert.deepEqual((await login(app, "off@example.com")).json(), { error: "account_disabled" });
  });

  test("连续输错后退避，等待结束可再试，成功后清零", async () => {
    let now = 1_000_000;
    const { app, db } = await setup({ throttle: new LoginThrottle(() => now) });
    await addUser(db, "sales@example.com");
    for (let i = 0; i < 4; i += 1) {
      assert.equal((await login(app, "sales@example.com", "wrong-password-1")).statusCode, 401);
    }
    const blocked = await login(app, "sales@example.com");
    assert.equal(blocked.statusCode, 429);
    assert.deepEqual(blocked.json(), { error: "too_many_attempts", retryAfter: 1 });
    assert.equal(blocked.headers["retry-after"], "1");
    now += 1_000;
    assert.equal((await login(app, "sales@example.com")).statusCode, 200);
  });

  test("请求体不合法返回 bad_request", async () => {
    const { app } = await setup();
    const response = await call(app, { method: "POST", url: "/api/auth/login", payload: { email: "a@b.cn" } });
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.json(), { error: "bad_request" });
    // Fastify 默认把 schema 之外的字段直接去掉，不会报错，也不会被用到。
    const extra = await call(app, { method: "POST", url: "/api/auth/login", payload: { email: "a@b.cn", password: "x", role: "admin" } });
    assert.deepEqual(extra.json(), { error: "invalid_credentials" });
    const tooLong = await call(app, { method: "POST", url: "/api/auth/login", payload: { email: "a@b.cn", password: "x".repeat(300) } });
    assert.equal(tooLong.statusCode, 400);
  });
});

describe("注册", () => {
  test("默认仅限邀请码：没码、错码都拒绝", async () => {
    const { app } = await setup();
    assert.deepEqual((await register(app, { email: "new@baidu.com" })).json(), { error: "invite_required" });
    const bad = await register(app, { email: "new@baidu.com", inviteCode: "AAAA-BBBB-CCCC" });
    assert.equal(bad.statusCode, 400);
    assert.deepEqual(bad.json(), { error: "invite_invalid" });
  });

  test("有效邀请码直接开通并登录，用完即失效", async () => {
    const { app, db } = await setup();
    const { code } = createInvite(db, { maxUses: 1 });
    const response = await register(app, { email: "new@baidu.com", inviteCode: code.toLowerCase().replaceAll("-", " ") });
    assert.equal(response.statusCode, 201);
    assert.equal(response.json().user.status, "active");
    assert.equal(response.json().user.role, "user");
    const token = sessionFrom(response)!;
    assert.equal((await call(app, { method: "GET", url: "/api/auth/me", cookie: token })).statusCode, 200);
    assert.deepEqual((await register(app, { email: "other@baidu.com", inviteCode: code })).json(), { error: "invite_invalid" });
  });

  test("邮箱已注册时不占用邀请码", async () => {
    const { app, db } = await setup();
    await addUser(db, "taken@baidu.com");
    const { code } = createInvite(db, { maxUses: 1 });
    const taken = await register(app, { email: "TAKEN@baidu.com", inviteCode: code });
    assert.equal(taken.statusCode, 409);
    assert.deepEqual(taken.json(), { error: "email_taken" });
    assert.equal((await register(app, { email: "fresh@baidu.com", inviteCode: code })).statusCode, 201);
  });

  test("过期的邀请码无效", async () => {
    const { app, db } = await setup();
    const { code } = createInvite(db, { expiresInMs: -1 });
    assert.deepEqual((await register(app, { email: "new@baidu.com", inviteCode: code })).json(), { error: "invite_invalid" });
  });

  test("开放注册且需审核：进入待审核，不发会话", async () => {
    const { app, db } = await setup();
    saveRegistrationSettings(db, { registrationMode: "open", allowedEmailDomains: [], requireApproval: true });
    const response = await register(app, { email: "self@baidu.com" });
    assert.equal(response.statusCode, 201);
    assert.equal(response.json().user.status, "pending");
    assert.equal(sessionFrom(response), undefined);
    assert.equal(findUserByEmail(db, "self@baidu.com")?.status, "pending");
  });

  test("开放注册不需审核：直接开通", async () => {
    const { app, db } = await setup();
    saveRegistrationSettings(db, { registrationMode: "open", allowedEmailDomains: [], requireApproval: false });
    const response = await register(app, { email: "self@baidu.com" });
    assert.equal(response.json().user.status, "active");
    assert.ok(sessionFrom(response));
  });

  test("没配置域名时不限制邮箱；配置后域名要完全一致，大小写不论", async () => {
    const { app, db } = await setup();
    saveRegistrationSettings(db, { registrationMode: "open", allowedEmailDomains: [], requireApproval: false });
    assert.equal((await register(app, { email: "a@gmail.com" })).statusCode, 201);
    saveRegistrationSettings(db, { registrationMode: "open", allowedEmailDomains: ["school.edu.cn"], requireApproval: false });
    for (const email of ["b@gmail.com", "b@mail.school.edu.cn", "b@school.edu.cn.cc", "b@notschool.edu.cn"]) {
      const response = await register(app, { email });
      assert.equal(response.statusCode, 403, email);
      assert.deepEqual(response.json(), { error: "email_domain_not_allowed" });
    }
    assert.equal((await register(app, { email: "Zhang.San@SCHOOL.edu.cn" })).statusCode, 201);
  });

  test("管理员配置了域名就按配置来", async () => {
    const { app, db } = await setup();
    saveRegistrationSettings(db, { registrationMode: "open", allowedEmailDomains: ["@Corp.com"], requireApproval: true });
    assert.deepEqual((await register(app, { email: "a@baidu.com" })).json(), { error: "email_domain_not_allowed" });
    assert.equal((await register(app, { email: "a@corp.com" })).statusCode, 201);
  });

  test("邀请码绕不过域名限制，域名不对时邀请码也不会被用掉", async () => {
    const { app, db } = await setup();
    saveRegistrationSettings(db, { registrationMode: "invite", allowedEmailDomains: ["baidu.com"], requireApproval: true });
    const { code } = createInvite(db, { maxUses: 1 });
    const outside = await register(app, { email: "b@gmail.com", inviteCode: code });
    assert.equal(outside.statusCode, 403);
    assert.deepEqual(outside.json(), { error: "email_domain_not_allowed" });
    assert.equal(findUserByEmail(db, "b@gmail.com"), undefined);
    const inside = await register(app, { email: "b@baidu.com", inviteCode: code });
    assert.equal(inside.statusCode, 201);
    assert.equal(inside.json().user.status, "active");
  });

  test("不填姓名就用邮箱 @ 前面的部分，填了就用填的", async () => {
    const { app, db } = await setup();
    saveRegistrationSettings(db, { registrationMode: "open", allowedEmailDomains: [], requireApproval: false });
    const bare = await register(app, { email: "zhangsan@baidu.com" });
    assert.equal(bare.json().user.displayName, "zhangsan");
    const blank = await register(app, { email: "lisi@baidu.com", displayName: "  " });
    assert.equal(blank.json().user.displayName, "lisi");
    const named = await register(app, { email: "wangwu@baidu.com", displayName: "王五" });
    assert.equal(named.json().user.displayName, "王五");
  });

  test("关闭注册", async () => {
    const { app, db } = await setup();
    saveRegistrationSettings(db, { registrationMode: "closed", allowedEmailDomains: [], requireApproval: true });
    assert.deepEqual((await register(app, { email: "a@baidu.com" })).json(), { error: "registration_closed" });
  });

  test("输入校验", async () => {
    const { app, db } = await setup();
    saveRegistrationSettings(db, { registrationMode: "open", allowedEmailDomains: [], requireApproval: true });
    assert.deepEqual((await register(app, { email: "not-an-email" })).json(), { error: "invalid_email" });
    assert.deepEqual((await register(app, { email: "a@baidu.com", displayName: "名".repeat(41) })).json(), { error: "invalid_display_name" });
    assert.deepEqual((await register(app, { email: "a@baidu.com", password: "short" })).json(), { error: "weak_password" });
    assert.deepEqual((await register(app, { email: "aaaaaaaaaaaa@baidu.com", password: "AAAAAAAAAAAA" })).json(), { error: "weak_password" });
    assert.deepEqual((await register(app, { email: "a@baidu.com", password: "seven77" })).json(), { error: "weak_password" });
    assert.deepEqual((await register(app, { email: "a@baidu.com", password: "Password123" })).json(), { error: "weak_password" });
    assert.equal((await register(app, { email: "a@baidu.com", password: "eight888" })).statusCode, 201);
  });

  test("注册接口按 IP 限频", async () => {
    const { app, db } = await setup();
    saveRegistrationSettings(db, { registrationMode: "closed", allowedEmailDomains: [], requireApproval: true });
    for (let i = 0; i < 10; i += 1) await register(app, { email: "a@example.com" });
    const limited = await register(app, { email: "a@example.com" });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json().error, "too_many_attempts");
    assert.ok(limited.json().retryAfter > 0);
  });
});

describe("前端静态文件", () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-web-"));
  fs.mkdirSync(path.join(dist, "assets"));
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>LCR</title>");
  fs.writeFileSync(path.join(dist, "assets", "app-abc123.js"), "console.log(1)");
  after(() => fs.rmSync(dist, { recursive: true, force: true }));

  test("页面路径回落到 index.html，资源长期缓存，接口仍返回 JSON", async () => {
    const { app } = await setup({ config: { webDistDir: dist } });
    const page = await app.inject({ method: "GET", url: "/login?next=%2F" });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /LCR/);
    assert.equal(page.headers["cache-control"], "no-cache");
    const asset = await app.inject({ method: "GET", url: "/assets/app-abc123.js" });
    assert.match(String(asset.headers["cache-control"]), /immutable/);
    assert.equal((await app.inject({ method: "GET", url: "/assets/missing.js" })).statusCode, 404);
    const api = await app.inject({ method: "GET", url: "/api/auth/me" });
    assert.equal(api.statusCode, 401);
    assert.deepEqual(api.json(), { error: "unauthenticated" });
  });
});
