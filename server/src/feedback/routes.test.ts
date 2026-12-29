import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildApp } from "../app.ts";
import { hashPassword } from "../auth/crypto.ts";
import { SESSION_COOKIE } from "../auth/routes.ts";
import { insertUser } from "../auth/store.ts";
import { loadConfig, type ServerConfig } from "../config.ts";
import { openDatabase, type Database } from "../db.ts";

// 反馈接口的集成测试：走完整的多部分上传、管理端查看/下载/标记/删除。

const PASSWORD = "correct-horse-battery";
const ORIGIN = "http://localhost";

interface Harness {
  app: FastifyInstance;
  db: Database;
  config: ServerConfig;
}

const opened: Harness[] = [];
const tmpDirs: string[] = [];
after(async () => {
  for (const { app, db } of opened) {
    await app.close();
    db.close();
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function setup(): Promise<Harness> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-feedback-"));
  tmpDirs.push(dataDir);
  const db = openDatabase(":memory:");
  const config = { ...loadConfig({}), dataDir, webDistDir: "/nonexistent", adminDistDir: "/nonexistent" };
  const app = await buildApp({ db, config });
  const harness = { app, db, config };
  opened.push(harness);
  return harness;
}

function call(app: FastifyInstance, options: InjectOptions & { cookie?: string }) {
  const { cookie, headers, ...rest } = options;
  return app.inject({
    ...rest,
    headers: { origin: ORIGIN, ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...headers },
  });
}

function sessionFrom(response: { cookies: Array<{ name: string; value: string }> }): string | undefined {
  return response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)?.value ?? undefined;
}

async function addUser(db: Database, email: string, role: "admin" | "user" = "user") {
  await insertUser(db, { email, displayName: email.split("@")[0], passwordHash: await hashPassword(PASSWORD), role, status: "active" });
}

async function login(app: FastifyInstance, email: string): Promise<string> {
  const response = await call(app, { method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
  assert.equal(response.statusCode, 200);
  return sessionFrom(response)!;
}

function multipart(fields: Record<string, string>, files: { name: string; data: string }[]): { body: Buffer; contentType: string } {
  const boundary = `----lcr-test-${Math.random().toString(16).slice(2)}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  for (const file of files) {
    parts.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="files"; filename="${file.name}"\r\ncontent-type: text/plain\r\n\r\n`));
    parts.push(Buffer.from(file.data, "utf8"));
    parts.push(Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

function submit(app: FastifyInstance, cookie: string, bodyText: string, files: { name: string; data: string }[] = []) {
  const { body, contentType } = multipart({ body: bodyText }, files);
  return call(app, { method: "POST", url: "/api/me/feedback", payload: body, headers: { "content-type": contentType }, cookie });
}

describe("反馈接口", () => {
  test("提交（带附件）→ 自己列表 → 管理端查看/下载 → 标记已处理 → 删除", async () => {
    const { app, db, config } = await setup();
    await addUser(db, "sales@example.com");
    const userCookie = await login(app, "sales@example.com");
    await addUser(db, "admin@example.com", "admin");
    const adminCookie = await login(app, "admin@example.com");

    const submitResponse = await submit(app, userCookie, "  界面有点卡\r\n加油  ", [{ name: "..\\截图.txt", data: "hello feedback" }]);
    assert.equal(submitResponse.statusCode, 201);
    const created = submitResponse.json().item;
    assert.equal(created.body, "界面有点卡\n加油");
    assert.equal(created.attachmentCount, 1);
    assert.equal(created.status, "new");

    // 附件按 <data>/feedback/<id>/<随机名> 落盘，权限 0600。
    const dir = path.join(config.dataDir, "feedback", created.id);
    const names = fs.readdirSync(dir);
    assert.equal(names.length, 1);
    assert.equal(fs.statSync(path.join(dir, names[0])).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(path.join(dir, names[0]), "utf8"), "hello feedback");

    const mine = await call(app, { method: "GET", url: "/api/me/feedback", cookie: userCookie });
    assert.equal(mine.statusCode, 200);
    assert.deepEqual(mine.json().items[0].summary, "界面有点卡");
    assert.equal(mine.json().items[0].attachmentCount, 1);

    const adminList = await call(app, { method: "GET", url: "/api/admin/feedback?status=new", cookie: adminCookie });
    assert.equal(adminList.statusCode, 200);
    const item = adminList.json().items[0];
    assert.equal(item.body, "界面有点卡\n加油");
    assert.equal(item.user.email, "sales@example.com");
    assert.equal(item.attachments[0].displayName, "截图.txt");
    assert.equal(item.attachments[0].size, "hello feedback".length);

    const download = await call(app, { method: "GET", url: `/api/admin/feedback/${created.id}/files/${item.attachments[0].id}`, cookie: adminCookie });
    assert.equal(download.statusCode, 200);
    assert.match(String(download.headers["content-disposition"]), /^attachment;/);
    assert.equal(download.headers["content-type"], "application/octet-stream");
    assert.equal(download.headers["x-content-type-options"], "nosniff");
    assert.equal(download.body, "hello feedback");

    const patched = await call(app, { method: "PATCH", url: `/api/admin/feedback/${created.id}`, payload: { status: "handled" }, cookie: adminCookie });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.json().item.status, "handled");
    assert.ok(patched.json().item.handledAt! > 0);
    const mineAfter = await call(app, { method: "GET", url: "/api/me/feedback", cookie: userCookie });
    assert.equal(mineAfter.json().items[0].status, "handled");

    const removed = await call(app, { method: "DELETE", url: `/api/admin/feedback/${created.id}`, cookie: adminCookie });
    assert.equal(removed.statusCode, 204);
    assert.equal(fs.existsSync(dir), false);
    const adminAfter = await call(app, { method: "GET", url: "/api/admin/feedback", cookie: adminCookie });
    assert.equal(adminAfter.json().items.length, 0);
  });

  test("未登录 401；普通用户访问管理端 403", async () => {
    const { app, db } = await setup();
    await addUser(db, "sales@example.com");
    const userCookie = await login(app, "sales@example.com");
    assert.equal((await call(app, { method: "GET", url: "/api/me/feedback" })).statusCode, 401);
    assert.equal((await call(app, { method: "GET", url: "/api/admin/feedback", cookie: userCookie })).statusCode, 403);
    assert.equal((await call(app, { method: "GET", url: "/api/admin/feedback" })).statusCode, 401);
  });

  test("空正文反馈 feedback_empty；不支持的类型 file_type_not_allowed", async () => {
    const { app, db } = await setup();
    await addUser(db, "sales@example.com");
    const cookie = await login(app, "sales@example.com");

    const empty = await submit(app, cookie, "   ");
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().error, "feedback_empty");

    const badType = await submit(app, cookie, "内容", [{ name: "virus.exe", data: "x" }]);
    assert.equal(badType.statusCode, 415);
    assert.equal(badType.json().error, "file_type_not_allowed");
  });

  test("每人每小时最多 10 条，第 11 条 429", async () => {
    const { app, db } = await setup();
    await addUser(db, "sales@example.com");
    const cookie = await login(app, "sales@example.com");
    for (let i = 0; i < 10; i += 1) {
      const response = await submit(app, cookie, `第 ${i} 条`);
      assert.equal(response.statusCode, 201);
    }
    const eleventh = await submit(app, cookie, "第 11 条");
    assert.equal(eleventh.statusCode, 429);
    assert.equal(eleventh.json().error, "too_many_attempts");
  });

  test("管理员回复 → 自动已处理；用户再回复 → 回到未处理；未读数跟着变", async () => {
    const { app, db } = await setup();
    await addUser(db, "sales@example.com");
    const userCookie = await login(app, "sales@example.com");
    await addUser(db, "管理员甲", "admin");
    const adminCookie = await login(app, "管理员甲");

    const created = (await submit(app, userCookie, "界面有点卡")).json().item;
    assert.equal(created.messageCount, 0);
    assert.equal(created.unread, false);

    // 管理员回复：状态自动变已处理并记处理人。
    const adminReply = await call(app, {
      method: "POST",
      url: `/api/admin/feedback/${created.id}/messages`,
      payload: { body: "  收到，正在排查  " },
      cookie: adminCookie,
    });
    assert.equal(adminReply.statusCode, 201);
    const handled = adminReply.json().item;
    assert.equal(handled.status, "handled");
    assert.ok(handled.handledAt! > 0);
    assert.equal(handled.handledBy.displayName, "管理员甲");
    assert.equal(handled.messages.length, 1);
    assert.equal(handled.messages[0].authorKind, "admin");
    assert.equal(handled.messages[0].body, "收到，正在排查");
    assert.equal(handled.messages[0].authorName, "管理员甲");

    // 用户列表：该条未读，未读总数 1，消息数 1。
    const mine = await call(app, { method: "GET", url: "/api/me/feedback", cookie: userCookie });
    assert.equal(mine.statusCode, 200);
    assert.equal(mine.json().unreadCount, 1);
    assert.equal(mine.json().items[0].unread, true);
    assert.equal(mine.json().items[0].messageCount, 1);

    // 用户端详情：看得到对话但看不到作者姓名；打开后未读清零。
    const detail = await call(app, { method: "GET", url: `/api/me/feedback/${created.id}`, cookie: userCookie });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().item.messages[0].authorKind, "admin");
    assert.equal("authorName" in detail.json().item.messages[0], false);
    assert.equal(detail.json().item.unread, false);
    const mineAfterRead = await call(app, { method: "GET", url: "/api/me/feedback", cookie: userCookie });
    assert.equal(mineAfterRead.json().unreadCount, 0);
    assert.equal(mineAfterRead.json().items[0].unread, false);

    // 用户回复：状态回未处理，处理人清掉。
    const userReply = await call(app, {
      method: "POST",
      url: `/api/me/feedback/${created.id}/messages`,
      payload: { body: "好的，谢谢" },
      cookie: userCookie,
    });
    assert.equal(userReply.statusCode, 201);
    assert.equal(userReply.json().item.status, "new");
    assert.equal(userReply.json().item.messages.length, 2);

    const adminList = await call(app, { method: "GET", url: "/api/admin/feedback", cookie: adminCookie });
    const item = adminList.json().items[0];
    assert.equal(item.status, "new");
    assert.equal(item.handledAt, null);
    assert.equal(item.messages[1].authorKind, "user");
    assert.equal(item.messages[1].authorName, "sales");
  });

  test("别人的反馈和不存在的一律 404", async () => {
    const { app, db } = await setup();
    await addUser(db, "sales@example.com");
    const userCookie = await login(app, "sales@example.com");
    await addUser(db, "other@example.com");
    const otherCookie = await login(app, "other@example.com");
    const created = (await submit(app, userCookie, "私密反馈")).json().item;

    assert.equal((await call(app, { method: "GET", url: `/api/me/feedback/${created.id}`, cookie: otherCookie })).statusCode, 404);
    const otherReply = await call(app, { method: "POST", url: `/api/me/feedback/${created.id}/messages`, payload: { body: "在吗" }, cookie: otherCookie });
    assert.equal(otherReply.statusCode, 404);
    assert.equal((await call(app, { method: "GET", url: "/api/me/feedback/not-exist", cookie: userCookie })).statusCode, 404);

    await addUser(db, "admin@example.com", "admin");
    const adminCookie = await login(app, "admin@example.com");
    const adminMissing = await call(app, { method: "POST", url: "/api/admin/feedback/not-exist/messages", payload: { body: "你好" }, cookie: adminCookie });
    assert.equal(adminMissing.statusCode, 404);
    // 确认别人的那条还在、没被别人的回复污染。
    const adminList = await call(app, { method: "GET", url: "/api/admin/feedback", cookie: adminCookie });
    assert.equal(adminList.json().items[0].messages.length, 0);
  });

  test("回复校验：空、超长、超过 100 条消息", async () => {
    const { app, db } = await setup();
    await addUser(db, "sales@example.com");
    const userCookie = await login(app, "sales@example.com");
    await addUser(db, "admin@example.com", "admin");
    const adminCookie = await login(app, "admin@example.com");
    const created = (await submit(app, userCookie, "反馈")).json().item;

    const empty = await call(app, { method: "POST", url: `/api/me/feedback/${created.id}/messages`, payload: { body: "   " }, cookie: userCookie });
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().error, "feedback_reply_empty");

    const tooLong = await call(app, { method: "POST", url: `/api/me/feedback/${created.id}/messages`, payload: { body: "好".repeat(2001) }, cookie: userCookie });
    assert.equal(tooLong.statusCode, 400);
    assert.equal(tooLong.json().error, "feedback_reply_too_long");

    // 塞满 100 条后，第 101 条 4xx。
    const fill = db.prepare("INSERT INTO feedback_messages (id, feedback_id, author_kind, body, created_at) VALUES (?, ?, 'admin', '填充', ?)");
    for (let i = 0; i < 100; i += 1) fill.run(`fm-test-${i}`, created.id, i);
    const fullUser = await call(app, { method: "POST", url: `/api/me/feedback/${created.id}/messages`, payload: { body: "第 101 条" }, cookie: userCookie });
    assert.equal(fullUser.statusCode, 400);
    assert.equal(fullUser.json().error, "feedback_messages_full");
    const fullAdmin = await call(app, { method: "POST", url: `/api/admin/feedback/${created.id}/messages`, payload: { body: "第 101 条" }, cookie: adminCookie });
    assert.equal(fullAdmin.statusCode, 400);
    assert.equal(fullAdmin.json().error, "feedback_messages_full");
  });
});