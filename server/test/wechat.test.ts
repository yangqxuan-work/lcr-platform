import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { WechatStatus } from "@lcr/shared";
import { buildApp } from "../src/app.ts";
import { hashPassword } from "../src/auth/crypto.ts";
import { SESSION_COOKIE } from "../src/auth/routes.ts";
import { insertUser } from "../src/auth/store.ts";
import { loadConfig, type ServerConfig } from "../src/config.ts";
import { openDatabase, type Database } from "../src/db.ts";
import { WechatService, NOTICE, chunkReply } from "../src/wechat/service.ts";
import { SecretStore } from "../src/wechat/store.ts";
import { FakeChannel, FakeHost, PEER, TOKEN, until } from "./wechat-fakes.ts";

const PASSWORD = "correct-horse-battery";
const ORIGIN = "http://localhost";
const cleanup: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

async function addUser(db: Database, email: string): Promise<string> {
  const user = await insertUser(db, { email, displayName: email.split("@")[0], passwordHash: await hashPassword(PASSWORD), role: "user", status: "active" });
  return user.id;
}

async function serviceSetup(options: { channel?: FakeChannel; host?: FakeHost; rate?: { max: number; windowMs: number }; now?: () => number } = {}) {
  const db = openDatabase(":memory:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-wechat-"));
  const events: string[] = [];
  const channel = options.channel ?? new FakeChannel();
  const host = options.host ?? new FakeHost();
  const service = new WechatService({ db, secrets: new SecretStore(dir), channel, host, pollIntervalMs: 5, replyTimeoutMs: 1000, rate: options.rate, now: options.now, log: (event) => events.push(event) });
  cleanup.push(async () => {
    await service.shutdown();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const alice = await addUser(db, "alice@example.com");
  const bob = await addUser(db, "bob@example.com");
  const connectAndWait = async (userId: string) => {
    await service.connect(userId);
    await until(() => service.status(userId).state === "connected");
  };
  return { db, dir, events, channel, host, service, alice, bob, connectAndWait };
}

describe("微信连接：状态和登录", () => {
  test("通道不可用时状态如实说明，连接不抛错", async () => {
    const { channel, service, alice } = await serviceSetup();
    channel.reason = "服务端还没有启用微信通道，请联系管理员。";
    assert.deepEqual(service.status(alice), { state: "unavailable", message: "微信连接暂不可用：服务端还没有启用微信通道，请联系管理员。" });
    assert.equal((await service.connect(alice)).state, "unavailable");
    assert.equal(channel.begun, 0);
  });

  test("扫码流程：等扫码 → 已扫码 → 已连接；数据库和接口里没有 token 和微信账号", async () => {
    const { channel, service, alice, db, dir } = await serviceSetup();
    channel.polls = [{ kind: "wait" }, { kind: "scanned" }];
    const first = await service.connect(alice);
    assert.deepEqual(first, { state: "waiting_scan", qr: "https://wx.example/qr/1" });
    await until(() => service.status(alice).state === "scanned");
    await until(() => service.status(alice).state === "connected");
    const status = service.status(alice);
    assert.equal(status.state, "connected");
    assert.equal(typeof status.connected_at, "number");
    assert.equal(JSON.stringify(status).includes(TOKEN), false);
    assert.equal(JSON.stringify(status).includes(PEER), false);

    const row = db.prepare("SELECT * FROM wechat_bindings WHERE user_id = ?").get(alice) as Record<string, unknown>;
    assert.equal(row.state, "connected");
    assert.equal(row.mirror, 0);
    assert.equal(JSON.stringify(row).includes(TOKEN), false);
    assert.equal(JSON.stringify(row).includes(PEER), false);
    assert.equal(JSON.stringify(row).includes("acct-1"), false);

    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    assert.equal(fs.statSync(path.join(dir, files[0]!)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.ok(fs.readFileSync(path.join(dir, files[0]!), "utf8").includes(TOKEN));
  });

  test("二维码过期会自动换新，超过 3 次换新后失败并提示重新连接", async () => {
    const { channel, service, alice } = await serviceSetup();
    channel.polls = [{ kind: "expired" }, { kind: "expired" }, { kind: "expired" }, { kind: "expired" }];
    await service.connect(alice);
    await until(() => service.status(alice).state === "failed");
    assert.equal(channel.begun, 4);
    assert.match(service.status(alice).message ?? "", /二维码已过期/);
  });

  test("单连接：已经连着或在等扫码时再点连接不会重复建立", async () => {
    const { channel, service, alice, connectAndWait } = await serviceSetup();
    await connectAndWait(alice);
    const before = channel.started;
    assert.equal((await service.connect(alice)).state, "connected");
    assert.equal(channel.started, before);
    assert.equal(channel.begun, 1);
  });

  test("同一个微信账号不能绑给两个 LCR 用户", async () => {
    const { service, alice, bob, connectAndWait } = await serviceSetup();
    await connectAndWait(alice);
    await service.connect(bob);
    await until(() => service.status(bob).state === "failed");
    assert.match(service.status(bob).message ?? "", /已经绑定了其他账号/);
    assert.equal(service.status(alice).state, "connected");
  });
});

describe("微信连接：收发消息", () => {
  test("文字进入自己的会话，回复只发回原微信，工具调用和思考不外发", async () => {
    const { channel, host, service, alice, db, connectAndWait } = await serviceSetup();
    await connectAndWait(alice);
    channel.inbound({ id: "m1", text: "  张三盗窃手机，怎么判？ " });
    await until(() => channel.sent.length === 1);
    assert.deepEqual(host.forUser(alice)[0]!.prompts, ["张三盗窃手机，怎么判？"]);
    assert.deepEqual(channel.sent, [{ peerId: PEER, text: "回复：张三盗窃手机，怎么判？" }]);
    assert.equal(channel.sent[0]!.text.includes("工具结果"), false);
    assert.equal(channel.sent[0]!.text.includes("内部思考"), false);

    const row = db.prepare("SELECT session_id FROM wechat_bindings WHERE user_id = ?").get(alice) as { session_id: string };
    assert.equal(row.session_id, host.forUser(alice)[0]!.id);
    channel.inbound({ id: "m2", text: "再问一句" });
    await until(() => channel.sent.length === 2);
    assert.equal(host.created, 1);
    assert.deepEqual(host.forUser(alice)[0]!.prompts, ["张三盗窃手机，怎么判？", "再问一句"]);
    assert.equal(service.status(alice).state, "connected");
  });

  test("不是绑定微信用户发来的消息被静默丢弃", async () => {
    const { channel, host, alice, connectAndWait } = await serviceSetup();
    await connectAndWait(alice);
    channel.inbound({ id: "x1", senderId: "wx-stranger", text: "你好" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(host.created, 0);
    assert.deepEqual(channel.sent, []);
  });

  test("没有绑定的用户收不到任何消息，也不会建立会话", async () => {
    const { channel, host, service, bob, alice, connectAndWait } = await serviceSetup();
    await connectAndWait(alice);
    assert.equal(service.status(bob).state, "none");
    channel.inbound({ id: "m1", text: "你好" });
    await until(() => channel.sent.length === 1);
    assert.equal(host.forUser(bob).length, 0);
  });

  test("两个用户各走各的会话，消息和回复不串", async () => {
    const channelA = new FakeChannel();
    const { service, alice, bob, host, connectAndWait } = await serviceSetup({ channel: channelA });
    await connectAndWait(alice);
    const handlersA = channelA.handlers!;
    channelA.account = { accountId: "acct-2", peerId: "wx-peer-bbbb", token: "TOKEN-B" };
    await connectAndWait(bob);
    const handlersB = channelA.handlers!;
    assert.notEqual(handlersA, handlersB);
    handlersA.onMessage({ id: "a", senderId: PEER, text: "甲的问题", createdAt: Date.now() });
    handlersB.onMessage({ id: "b", senderId: "wx-peer-bbbb", text: "乙的问题", createdAt: Date.now() });
    await until(() => channelA.sent.length === 2);
    assert.deepEqual(host.forUser(alice)[0]!.prompts, ["甲的问题"]);
    assert.deepEqual(host.forUser(bob)[0]!.prompts, ["乙的问题"]);
    assert.equal(service.status(alice).state, "connected");
  });

  test("连接之前的历史消息不补发；同一条消息只处理一次", async () => {
    const { channel, host, alice, connectAndWait } = await serviceSetup();
    await connectAndWait(alice);
    channel.inbound({ id: "old", text: "很久以前发的", createdAt: Date.now() - 3_600_000 });
    channel.inbound({ id: "new", text: "刚发的" });
    channel.inbound({ id: "new", text: "刚发的" });
    await until(() => channel.sent.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(host.forUser(alice)[0]!.prompts, ["刚发的"]);
    assert.equal(channel.sent.length, 1);
  });

  test("太长的消息回固定提示，不进会话", async () => {
    const { channel, host, alice, connectAndWait } = await serviceSetup({ rate: { max: 3, windowMs: 60_000 } });
    await connectAndWait(alice);
    channel.inbound({ id: "big", text: "字".repeat(4001) });
    await until(() => channel.sent.length === 1);
    assert.equal(channel.sent[0]!.text, NOTICE.tooLong);
    assert.equal(host.created, 0);
  });

  test("发得太快回固定提示，窗口内超出的消息不进会话", async () => {
    const { channel, host, alice, connectAndWait } = await serviceSetup({ rate: { max: 2, windowMs: 60_000 } });
    await connectAndWait(alice);
    channel.inbound({ id: "r1", text: "一" });
    channel.inbound({ id: "r2", text: "二" });
    channel.inbound({ id: "r3", text: "三" });
    await until(() => channel.sent.some((item) => item.text === NOTICE.tooFast) && channel.sent.length === 3);
    assert.deepEqual(host.forUser(alice)[0]!.prompts, ["一", "二"]);
  });

  test("会话报错时只回固定提示，不带内部信息", async () => {
    const host = new FakeHost();
    host.options = { failWith: "prompt_error" };
    const { channel, alice, connectAndWait } = await serviceSetup({ host });
    await connectAndWait(alice);
    channel.inbound({ id: "m1", text: "你好" });
    await until(() => channel.sent.length === 1);
    assert.equal(channel.sent[0]!.text, NOTICE.failed);
    host.options = { failWith: "send" };
    channel.inbound({ id: "m2", text: "再来" });
    await until(() => channel.sent.length === 2);
    assert.equal(channel.sent[1]!.text, NOTICE.failed);
  });

  test("日志里只有固定事件码，没有 token、微信账号和消息正文", async () => {
    const host = new FakeHost();
    host.options = { failWith: "send" };
    const { channel, events, alice, connectAndWait } = await serviceSetup({ host });
    await connectAndWait(alice);
    channel.inbound({ id: "m1", text: "含有机密的案情" });
    await until(() => channel.sent.length === 1);
    assert.ok(events.length > 0);
    const logged = events.join("|");
    for (const secret of [TOKEN, PEER, "acct-1", "含有机密的案情", "internal detail"]) assert.equal(logged.includes(secret), false, secret);
  });

  test("长回复按段拆开，超长的结尾换成提示", () => {
    assert.deepEqual(chunkReply("短回复"), ["短回复"]);
    const long = chunkReply("段".repeat(1800 * 8));
    assert.equal(long.length, 7);
    assert.equal(long.at(-1), NOTICE.truncated);
    assert.ok(long.slice(0, 6).every((part) => part.length <= 1800));
  });
});

describe("微信连接：断开、重连、解绑", () => {
  test("登录失效：状态变失败并清掉凭据，重连走重新扫码", async () => {
    const { channel, service, alice, dir, connectAndWait } = await serviceSetup();
    await connectAndWait(alice);
    channel.handlers!.onClosed("login_expired");
    assert.equal(service.status(alice).state, "failed");
    assert.match(service.status(alice).message ?? "", /登录已失效/);
    assert.equal(fs.readdirSync(dir).length, 0);
    const reconnected = await service.reconnect(alice);
    assert.equal(reconnected.state, "waiting_scan");
    await until(() => service.status(alice).state === "connected");
  });

  test("网络中断：保留凭据，重连直接恢复，不用重新扫码", async () => {
    const { channel, service, alice, dir, connectAndWait } = await serviceSetup();
    await connectAndWait(alice);
    channel.handlers!.onClosed("network");
    assert.equal(service.status(alice).state, "failed");
    assert.equal(fs.readdirSync(dir).length, 1);
    const begun = channel.begun;
    assert.equal((await service.reconnect(alice)).state, "connected");
    assert.equal(channel.begun, begun);
    channel.inbound({ id: "after", text: "重连后的消息" });
    await until(() => channel.sent.length === 1);
  });

  test("解绑：凭据和绑定记录删除，之后的消息不再接入，处理到一半的回复也不发", async () => {
    const host = new FakeHost();
    host.options = { delayMs: 80 };
    const { channel, service, alice, db, dir, connectAndWait } = await serviceSetup({ host });
    await connectAndWait(alice);
    channel.inbound({ id: "m1", text: "处理中的问题" });
    await until(() => host.forUser(alice).length === 1 && host.forUser(alice)[0]!.prompts.length === 1);
    assert.deepEqual(await service.unbind(alice), { state: "none" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(channel.sent, []);
    assert.equal(channel.stopped, 1);
    assert.equal(fs.readdirSync(dir).length, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM wechat_bindings").get() as { n: number }).n, 0);
    channel.handlers!.onMessage({ id: "m2", senderId: PEER, text: "解绑后", createdAt: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(host.forUser(alice)[0]!.prompts.length, 1);
    assert.equal(service.status(alice).state, "none");
  });

  test("服务重启后按已保存的凭据恢复连接；启动失败标成失败", async () => {
    const { channel, service, alice, connectAndWait } = await serviceSetup();
    await connectAndWait(alice);
    const startedBefore = channel.started;
    await service.shutdown();
    assert.equal(service.status(alice).state, "failed");
    await service.resume();
    assert.equal(channel.started, startedBefore + 1);
    assert.equal(service.status(alice).state, "connected");
    await service.shutdown();
    channel.failStart = true;
    await service.resume();
    assert.equal(service.status(alice).state, "failed");
    assert.match(service.status(alice).message ?? "", /没能连上微信/);
  });
});

describe("微信连接：HTTP 接口", () => {
  async function appSetup() {
    const db = openDatabase(":memory:");
    const channel = new FakeChannel();
    const host = new FakeHost();
    const config: ServerConfig = { ...loadConfig({}), webDistDir: "/nonexistent", adminDistDir: "/nonexistent", dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "lcr-wechat-app-")) };
    config.systemDir = path.join(config.dataDir, "system");
    const app: FastifyInstance = await buildApp({ db, config, wechat: { channel, host, resume: false, pollIntervalMs: 5 } });
    cleanup.push(async () => {
      await app.close();
      db.close();
      fs.rmSync(config.dataDir, { recursive: true, force: true });
    });
    const login = async (email: string) => {
      await addUser(db, email);
      const response = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD }, headers: { origin: ORIGIN } });
      assert.equal(response.statusCode, 200, response.body);
      return response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)!.value;
    };
    const call = (options: InjectOptions & { cookie?: string; origin?: string | null }) => {
      const { cookie, origin = ORIGIN, headers, ...rest } = options;
      return app.inject({ ...rest, headers: { ...(origin ? { origin } : {}), ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...headers } });
    };
    return { call, login, channel, host };
  }

  test("四个接口都要登录；写请求要同源", async () => {
    const { call, login } = await appSetup();
    for (const [method, url] of [["GET", "/api/wechat/status"], ["POST", "/api/wechat/connect"], ["POST", "/api/wechat/reconnect"], ["DELETE", "/api/wechat/binding"]] as const) {
      assert.equal((await call({ method, url })).statusCode, 401, `${method} ${url}`);
    }
    const cookie = await login("alice@example.com");
    for (const [method, url] of [["POST", "/api/wechat/connect"], ["DELETE", "/api/wechat/binding"]] as const) {
      const response = await call({ method, url, cookie, origin: "https://evil.example" });
      assert.equal(response.statusCode, 403, `${method} ${url}`);
    }
  });

  test("连接 → 扫码 → 已连接 → 解绑，用户之间互不可见，响应里没有凭据", async () => {
    const { call, login, channel } = await appSetup();
    const alice = await login("alice@example.com");
    const bob = await login("bob@example.com");
    assert.deepEqual((await call({ method: "GET", url: "/api/wechat/status", cookie: alice })).json(), { state: "none" });
    channel.polls = [{ kind: "wait" }];
    const connect = await call({ method: "POST", url: "/api/wechat/connect", cookie: alice });
    assert.equal(connect.statusCode, 200);
    assert.deepEqual(connect.json(), { state: "waiting_scan", qr: "https://wx.example/qr/1" });
    await until(() => channel.started === 1);
    const status = await call({ method: "GET", url: "/api/wechat/status", cookie: alice });
    const body = status.json() as WechatStatus;
    assert.equal(body.state, "connected");
    for (const text of [TOKEN, PEER, "acct-1"]) assert.equal(status.body.includes(text), false, text);
    assert.deepEqual((await call({ method: "GET", url: "/api/wechat/status", cookie: bob })).json(), { state: "none" });
    const unbound = await call({ method: "DELETE", url: "/api/wechat/binding", cookie: alice });
    assert.deepEqual(unbound.json(), { state: "none" });
    assert.deepEqual((await call({ method: "GET", url: "/api/wechat/status", cookie: alice })).json(), { state: "none" });
  });

  test("没有启用微信通道时接口照常返回 unavailable", async () => {
    const { call, login, channel } = await appSetup();
    channel.reason = "测试关闭";
    const cookie = await login("alice@example.com");
    const response = await call({ method: "POST", url: "/api/wechat/connect", cookie });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { state: "unavailable", message: "微信连接暂不可用：测试关闭" });
  });
});
