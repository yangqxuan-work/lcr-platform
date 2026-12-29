import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions } from "fastify";
import { bootstrapAgentEnv } from "../src/agent/bootstrap.ts";
import { createFakeErf } from "./fake-erf.ts";
import { docx, pdf } from "./fixtures.ts";

// 文件接口：工作目录、附件上传；技能目录不给浏览器。Pi 在加载时读环境变量，所以先准备好环境再导入。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-files-test-"));
const systemDir = path.join(tmp, "system");
const usersDir = path.join(tmp, "users");
fs.mkdirSync(systemDir, { recursive: true });
bootstrapAgentEnv(systemDir);

const { buildApp } = await import("../src/app.ts");
const { hashPassword } = await import("../src/auth/crypto.ts");
const { SESSION_COOKIE } = await import("../src/auth/routes.ts");
const { insertUser } = await import("../src/auth/store.ts");
const { loadConfig } = await import("../src/config.ts");
const { openDatabase } = await import("../src/db.ts");
const { EMPTY_CATALOG } = await import("../src/agent/catalog.ts");
const { AgentRegistry } = await import("../src/agent/registry.ts");
const { closeAllFileWatches, safeFileName } = await import("../src/agent/files.ts");
const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { InMemoryCredentialStore } = await import("@earendil-works/pi-ai");

const PASSWORD = "correct-horse-battery";
const ORIGIN = "http://localhost";

// 用临时的助手目录，不依赖仓库里的真实内容。
const agentRoot = path.join(tmp, "agent");
const skillDir = path.join(agentRoot, "skills", "lcr-legal-agent");
fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
fs.writeFileSync(path.join(agentRoot, "SYSTEM.md"), "测试用系统提示词");
fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# 技能说明");
fs.writeFileSync(path.join(skillDir, "references", "products.md"), "# 产品");
const outside = path.join(tmp, "outside.md");
fs.writeFileSync(outside, "不该被读到");

const config = {
  ...loadConfig({}),
  webDistDir: "/nonexistent",
  adminDistDir: "/nonexistent",
  dataDir: tmp,
  systemDir,
  usersDir,
  agentRoot,
};
const db = openDatabase(":memory:");
const registry = new AgentRegistry({
  config,
  catalog: EMPTY_CATALOG,
  erf: createFakeErf(),
  createRuntime: () => ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false }),
});
const app: FastifyInstance = await buildApp({ db, config, agent: registry });

after(async () => {
  closeAllFileWatches();
  await registry.disposeAll();
  await app.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function call(options: InjectOptions & { cookie?: string }) {
  const { cookie, headers, ...rest } = options;
  return app.inject({
    ...rest,
    headers: { origin: ORIGIN, ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...headers },
  });
}

async function salesUser(email: string) {
  const user = insertUser(db, { email, displayName: email.split("@")[0], passwordHash: await hashPassword(PASSWORD), role: "user", status: "active" });
  const response = await call({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
  assert.equal(response.statusCode, 200, response.body);
  return { user, cookie: response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)!.value };
}

const alice = await salesUser("alice@example.com");
const bob = await salesUser("bob@example.com");

function workspaceOf(userId: string): string {
  return path.join(usersDir, userId, "workspace");
}

/** 页面用的文件地址：虚拟路径每段单独编码。 */
function fileUrl(virtualPath: string, type?: string): string {
  const encoded = virtualPath.split("/").map(encodeURIComponent).join("/");
  return `/api/files${encoded}${type ? `?type=${type}` : ""}`;
}

/** 按浏览器的样子拼 multipart：UTF-8 文件名原样放在引号里。 */
function multipart(files: { name: string; data: Buffer | string; field?: string }[]) {
  const boundary = `----lcr${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const file of files) {
    const name = file.name.replace(/"/g, "%22");
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field ?? "files"}"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    chunks.push(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

function upload(cookie: string, files: Parameters<typeof multipart>[0], target = "/workspace/intake") {
  return call({ method: "POST", url: fileUrl(target, "upload"), cookie, ...multipart(files) });
}

describe("浏览文件", () => {
  test("没登录不能访问", async () => {
    assert.equal((await call({ method: "GET", url: fileUrl("/workspace") })).statusCode, 401);
    assert.equal((await call({ method: "POST", url: fileUrl("/workspace/intake", "upload"), ...multipart([{ name: "a.md", data: "x" }]) })).statusCode, 401);
  });

  test("技能目录一律当作不存在：真实路径下也一样", async () => {
    const realSkill = fs.realpathSync(skillDir);
    const urls = [
      fileUrl(realSkill),
      fileUrl(`${realSkill}/SKILL.md`, "read"),
      fileUrl(`${realSkill}/references/products.md`, "read"),
    ];
    for (const url of urls) {
      const response = await call({ method: "GET", url, cookie: alice.cookie });
      assert.equal(response.statusCode, 404, `${url}: ${response.body}`);
      assert.ok(!response.body.includes(tmp), url);
    }
  });

  test("列工作目录：目录排在前面，不列隐藏文件和符号链接", async () => {
    const workspace = workspaceOf(alice.user.id);
    fs.writeFileSync(path.join(workspace, "说明.md"), "x");
    fs.writeFileSync(path.join(workspace, ".隐藏.md"), "隐藏");
    fs.symlinkSync(outside, path.join(workspace, "外链.md"));
    const response = await call({ method: "GET", url: fileUrl("/workspace"), cookie: alice.cookie });
    const body = response.json();
    const names = body.entries.map((entry: { name: string }) => entry.name);
    assert.deepEqual(names.slice(0, 2).sort(), ["intake", "reports"]);
    assert.ok(names.includes("说明.md"));
    assert.ok(!names.includes("外链.md"), names.join(","));
    assert.ok(!names.some((name: string) => name.startsWith(".")), names.join(","));
    assert.ok(!response.body.includes(tmp));
  });

  test("读工作目录里的文件", async () => {
    const response = await call({ method: "GET", url: fileUrl("/workspace/说明.md", "read"), cookie: alice.cookie });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { content: "x", language: "markdown", size: 1 });
  });

  test("拒绝 ..、隐藏文件、符号链接和不存在的文件", async () => {
    const cases: [string, number][] = [
      ["/api/files/workspace/..%2F..%2F..?type=list", 403],
      ["/api/files/workspace/.%E9%9A%90%E8%97%8F.md?type=read", 403],
      ["/api/files/workspace/%2Epi?type=list", 403],
      [fileUrl("/workspace/外链.md", "read"), 403],
      [fileUrl("/workspace/没有这个.md", "read"), 404],
      ["/api/files/workspace/a%5Cb.md?type=read", 400],
    ];
    for (const [url, status] of cases) {
      const response = await call({ method: "GET", url, cookie: alice.cookie });
      assert.equal(response.statusCode, status, `${url}: ${response.body}`);
      assert.ok(!response.body.includes(tmp), url);
    }
  });

  test("读不到别人的工作目录", async () => {
    const reports = path.join(workspaceOf(alice.user.id), "reports");
    fs.writeFileSync(path.join(reports, "甲方案.md"), "alice 的报告");
    assert.equal((await call({ method: "GET", url: fileUrl("/workspace/reports/甲方案.md", "read"), cookie: bob.cookie })).statusCode, 404);
    // 用真实路径也不行：只放行自己的工作目录。
    const real = fs.realpathSync(path.join(reports, "甲方案.md"));
    assert.equal((await call({ method: "GET", url: fileUrl(real, "read"), cookie: bob.cookie })).statusCode, 403);
    assert.equal((await call({ method: "GET", url: fileUrl(real, "read"), cookie: alice.cookie })).statusCode, 200);
  });

  test("真实路径不能读工作目录以外的文件", async () => {
    for (const bad of [fs.realpathSync(path.join(agentRoot, "SYSTEM.md")), "/etc/hosts", fs.realpathSync(outside)]) {
      assert.equal((await call({ method: "GET", url: fileUrl(bad, "read"), cookie: alice.cookie })).statusCode, 403, bad);
    }
    // 真实路径只能读单个文件，不能列目录。
    const workspace = fs.realpathSync(workspaceOf(alice.user.id));
    assert.equal((await call({ method: "GET", url: fileUrl(workspace, "list"), cookie: alice.cookie })).statusCode, 403);
  });

  test("不认识的 type 报 400", async () => {
    assert.equal((await call({ method: "GET", url: fileUrl("/workspace/说明.md", "exec"), cookie: alice.cookie })).statusCode, 400);
  });
});

describe("下载、预览和文件信息", () => {
  const intake = () => path.join(workspaceOf(alice.user.id), "intake");

  test("下载带原文件名，按附件发送", async () => {
    fs.writeFileSync(path.join(workspaceOf(alice.user.id), "reports", "某制造企业.md"), "# 某制造企业\n\n试点三个月后扩容");
    const response = await call({ method: "GET", url: fileUrl("/workspace/reports/某制造企业.md", "download"), cookie: alice.cookie });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-type"], "application/octet-stream");
    assert.match(String(response.headers["content-disposition"]), /^attachment; filename="_+\.md"; filename\*=UTF-8''%E6%9F%90/);
    assert.equal(response.body, "# 某制造企业\n\n试点三个月后扩容");
  });

  test("pdf 按原样发送，支持 Range，允许被自己的页面嵌入", async () => {
    const file = pdf("Hello LCR");
    fs.writeFileSync(path.join(intake(), "方案.pdf"), file);
    const url = fileUrl("/workspace/intake/方案.pdf", "read");
    const whole = await call({ method: "GET", url, cookie: alice.cookie });
    assert.equal(whole.statusCode, 200);
    assert.equal(whole.headers["content-type"], "application/pdf");
    assert.equal(whole.headers["x-frame-options"], "SAMEORIGIN");
    assert.equal(whole.headers["content-security-policy"], "frame-ancestors 'self'");
    assert.equal(whole.rawPayload.length, file.length);

    const part = await call({ method: "GET", url, cookie: alice.cookie, headers: { range: "bytes=0-7" } });
    assert.equal(part.statusCode, 206);
    assert.equal(part.headers["content-range"], `bytes 0-7/${file.length}`);
    assert.equal(part.body, "%PDF-1.4");
    const tail = await call({ method: "GET", url, cookie: alice.cookie, headers: { range: "bytes=-6" } });
    assert.equal(tail.body, "%%EOF\n");
    const bad = await call({ method: "GET", url, cookie: alice.cookie, headers: { range: `bytes=${file.length}-` } });
    assert.equal(bad.statusCode, 416);
    assert.equal(bad.headers["content-range"], `bytes */${file.length}`);
  });

  test("其他接口仍然不许被嵌入", async () => {
    const response = await call({ method: "GET", url: fileUrl("/workspace/说明.md", "read"), cookie: alice.cookie });
    assert.equal(response.headers["x-frame-options"], "DENY");
  });

  test("文件信息", async () => {
    const meta = (await call({ method: "GET", url: fileUrl("/workspace/intake/方案.pdf", "meta"), cookie: alice.cookie })).json();
    assert.equal(meta.mime, "application/pdf");
    assert.equal(meta.previewKind, "pdf");
    assert.equal(typeof meta.size, "number");
    assert.ok(!Number.isNaN(Date.parse(meta.modified)));
    const md = (await call({ method: "GET", url: fileUrl("/workspace/说明.md", "meta"), cookie: alice.cookie })).json();
    assert.equal(md.language, "markdown");
    assert.equal(md.previewKind, undefined);
  });

  test("docx 预览成只有文字的页面，内容经过转义", async () => {
    fs.writeFileSync(path.join(intake(), "纪要.docx"), docx(["拜访纪要", "&lt;script&gt;alert(1)&lt;/script&gt;"]));
    const response = await call({ method: "GET", url: fileUrl("/workspace/intake/纪要.docx", "preview"), cookie: alice.cookie });
    assert.equal(response.statusCode, 200, response.body);
    assert.match(String(response.headers["content-type"]), /^text\/html/);
    assert.match(String(response.headers["content-security-policy"]), /default-src 'none'/);
    assert.equal(response.headers["x-frame-options"], "SAMEORIGIN");
    assert.match(response.body, /<p>拜访纪要<\/p>/);
    assert.ok(!response.body.includes("<script>"));
    assert.match(response.body, /&#60;script&#62;/);

    // docx 不能当文本读；别的文件不能预览。
    assert.equal((await call({ method: "GET", url: fileUrl("/workspace/intake/纪要.docx", "read"), cookie: alice.cookie })).statusCode, 415);
    assert.equal((await call({ method: "GET", url: fileUrl("/workspace/说明.md", "preview"), cookie: alice.cookie })).statusCode, 400);
  });

  test("二进制内容不能当文本读", async () => {
    fs.writeFileSync(path.join(intake(), "坏.txt"), Buffer.from([0x00, 0x01, 0x02]));
    const response = await call({ method: "GET", url: fileUrl("/workspace/intake/坏.txt", "read"), cookie: alice.cookie });
    assert.equal(response.statusCode, 415);
    assert.equal(response.json().message, "这个文件不是文本，不能在页面里打开");
  });
});

describe("监听文件变化", () => {
  test("先发 connected，文件改了发 change", async () => {
    const reports = path.join(workspaceOf(alice.user.id), "reports");
    const file = path.join(reports, "跟进.md");
    fs.writeFileSync(file, "第一版");
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}${fileUrl("/workspace/reports/跟进.md", "watch")}`, {
      headers: { cookie: `${SESSION_COOKIE}=${alice.cookie}` },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);

    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const events: { event: string; data: Record<string, unknown> }[] = [];
    let buffer = "";
    const readUntil = async (name: string) => {
      while (!events.some((item) => item.event === name)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`事件流提前结束，收到：${events.map((item) => item.event).join(",")}`);
        buffer += value;
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          const event = block.split("\n").find((line) => line.startsWith("event: "))?.slice(7);
          const data = block.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
          if (event && data) events.push({ event, data: JSON.parse(data) });
        }
      }
    };
    await readUntil("connected");
    assert.deepEqual(events[0], { event: "connected", data: { path: "/workspace/reports/跟进.md" } });

    fs.writeFileSync(file, "第二版，内容更长");
    await readUntil("change");
    const change = events.find((item) => item.event === "change")!;
    assert.equal(change.data.size, Buffer.byteLength("第二版，内容更长"));
    controller.abort();
  });

  test("不存在的文件和别人的文件不能监听", async () => {
    assert.equal((await call({ method: "GET", url: fileUrl("/workspace/reports/没有.md", "watch"), cookie: alice.cookie })).statusCode, 404);
    assert.equal((await call({ method: "GET", url: fileUrl("/workspace/reports/跟进.md", "watch"), cookie: bob.cookie })).statusCode, 404);
  });
});

describe("上传附件", () => {
  const intakeOf = (userId: string) => path.join(workspaceOf(userId), "intake");

  test("四种文件都能传；pdf、docx 另存一份文字，md、txt 统一存成 UTF-8", async () => {
    const gbkText = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xbc, 0xcd, 0xd2, 0xaa]); // "中文纪要"
    const response = await upload(bob.cookie, [
      { name: "客户背景.md", data: "# 客户背景\n\n华东制造企业" },
      { name: "电话纪要.txt", data: gbkText },
      { name: "方案.docx", data: docx(["方案概要", "预算 50 万"]) },
      { name: "报价.pdf", data: pdf("Quote 2026") },
    ]);
    assert.equal(response.statusCode, 200, response.body);
    const { files } = response.json();
    assert.deepEqual(files.map((file: { mention: string }) => file.mention), [
      "intake/客户背景.md",
      "intake/电话纪要.txt",
      "intake/方案.docx.txt",
      "intake/报价.pdf.txt",
    ]);
    assert.deepEqual(files.map((file: { converted: boolean }) => file.converted), [false, false, true, true]);
    assert.equal(files[2].path, "/workspace/intake/方案.docx");
    assert.ok(!response.body.includes(tmp));

    const dir = intakeOf(bob.user.id);
    assert.equal(fs.readFileSync(path.join(dir, "电话纪要.txt"), "utf8"), "中文纪要");
    assert.equal(fs.readFileSync(path.join(dir, "方案.docx.txt"), "utf8"), "方案概要\n预算 50 万");
    assert.match(fs.readFileSync(path.join(dir, "报价.pdf.txt"), "utf8"), /Quote 2026/);
    assert.equal(fs.statSync(path.join(dir, "方案.docx")).mode & 0o777, 0o600);
  });

  test("同名文件不覆盖，依次加编号", async () => {
    const first = (await upload(bob.cookie, [{ name: "方案.docx", data: docx(["第二份"]) }])).json();
    assert.equal(first.files[0].name, "方案 (2).docx");
    assert.equal(first.files[0].mention, "intake/方案 (2).docx.txt");
    // 已经有 "备忘.md.txt" 时，"备忘.md" 也要让开，免得和 docx 转出来的文字混在一起。
    fs.writeFileSync(path.join(intakeOf(bob.user.id), "备忘.md.txt"), "占位");
    const second = (await upload(bob.cookie, [{ name: "备忘.md", data: "新备忘" }, { name: "备忘.md", data: "又一份" }])).json();
    assert.deepEqual(second.files.map((file: { name: string }) => file.name), ["备忘 (2).md", "备忘 (3).md"]);
    assert.equal(fs.readFileSync(path.join(intakeOf(bob.user.id), "客户背景.md"), "utf8"), "# 客户背景\n\n华东制造企业");
  });

  test("文件名里的路径、引号和 filename* 都处理好", async () => {
    const boundary = "----lcr-star";
    const payload = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="x.md"; filename*=UTF-8''${encodeURIComponent("../../拜访 记录.md")}\r\n\r\n内容\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n不是文件\r\n` +
        `--${boundary}--\r\n`,
    );
    const response = await call({
      method: "POST",
      url: fileUrl("/workspace/intake", "upload"),
      cookie: alice.cookie,
      payload,
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().files.map((file: { name: string }) => file.name), ["拜访 记录.md"]);

    const quoted = (await upload(alice.cookie, [{ name: '报价"终版".md', data: "终版" }])).json();
    assert.equal(quoted.files[0].name, '报价"终版".md');
  });

  test("不支持的类型整批拒绝，什么都不保存", async () => {
    const before = fs.readdirSync(intakeOf(alice.user.id)).sort();
    const response = await upload(alice.cookie, [{ name: "好的.md", data: "可以" }, { name: "表格.xlsx", data: "PK" }]);
    assert.equal(response.statusCode, 415);
    assert.equal(response.json().error, "file_type_not_allowed");
    assert.equal(response.json().message, "「表格.xlsx」不是 md、txt、pdf、docx 文件");
    assert.deepEqual(fs.readdirSync(intakeOf(alice.user.id)).sort(), before);
  });

  test("读不出文字的文件报出来", async () => {
    for (const file of [
      { name: "空.txt", data: "  \n" },
      { name: "坏.pdf", data: "%PDF-1.4 broken" },
      { name: "假.docx", data: "not a zip" },
      { name: "图片.md", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]) },
    ]) {
      const response = await upload(alice.cookie, [file]);
      assert.equal(response.statusCode, 422, `${file.name}: ${response.body}`);
      assert.equal(response.json().error, "attachment_unreadable");
      assert.match(response.json().message, new RegExp(`「${file.name}」读不出文字`));
    }
  });

  test("数量、大小、位置和格式不对都拒绝", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => ({ name: `${i}.md`, data: "x" }));
    assert.equal((await upload(alice.cookie, eleven)).statusCode, 413);
    const big = await upload(alice.cookie, [{ name: "大.txt", data: Buffer.alloc(20 * 1024 * 1024 + 1, 0x61) }]);
    assert.equal(big.statusCode, 413);
    assert.equal(big.json().message, "「大.txt」超过 20MB");

    const elsewhere = await upload(alice.cookie, [{ name: "a.md", data: "x" }], "/workspace/reports");
    assert.equal(elsewhere.statusCode, 403);
    assert.equal(elsewhere.json().error, "path_not_allowed");
    assert.equal((await upload(alice.cookie, [{ name: "a.md", data: "x" }], "/workspace/intake/..")).statusCode, 403);
    assert.equal((await upload(alice.cookie, [{ name: "a.md", data: "x", field: "other" }])).statusCode, 400);

    const json = await call({ method: "POST", url: fileUrl("/workspace/intake", "upload"), cookie: alice.cookie, payload: { files: [] } });
    assert.equal(json.statusCode, 400);
    const noType = await call({ method: "POST", url: fileUrl("/workspace/intake"), cookie: alice.cookie, ...multipart([{ name: "a.md", data: "x" }]) });
    assert.equal(noType.statusCode, 400);
  });

  test("别人看不到我的附件；审计只记个数和大小", async () => {
    const list = (await call({ method: "GET", url: fileUrl("/workspace/intake"), cookie: alice.cookie })).json();
    assert.ok(!list.entries.some((entry: { name: string }) => entry.name === "客户背景.md"));
    assert.equal((await call({ method: "GET", url: fileUrl("/workspace/intake/客户背景.md", "read"), cookie: alice.cookie })).statusCode, 404);

    const rows = db.prepare("SELECT user_id, detail FROM audit_events WHERE type = ?").all("user.upload_attachments") as { user_id: string; detail: string }[];
    assert.ok(rows.length >= 3);
    for (const row of rows) {
      assert.deepEqual(Object.keys(JSON.parse(row.detail)).sort(), ["bytes", "count"]);
      assert.ok(!/\.md|\.pdf|\.docx|\.txt|方案|纪要/.test(row.detail), row.detail);
    }
  });
});

describe("附件文件名", () => {
  test("只留文件名本身", () => {
    assert.equal(safeFileName("../../etc/passwd.md"), "passwd.md");
    assert.equal(safeFileName("C:\\Users\\销售\\方案.docx"), "方案.docx");
    assert.equal(safeFileName("..方案.md"), "方案.md");
    assert.equal(safeFileName("纪\u0000要\n.txt"), "纪要.txt");
    assert.equal(safeFileName("   "), "附件");
    assert.equal(safeFileName(".md"), "md");
  });

  test("太长的截短，保留扩展名", () => {
    const name = safeFileName(`${"很长的文件名".repeat(30)}.pdf`);
    assert.ok(Buffer.byteLength(name) <= 180, name);
    assert.ok(name.endsWith(".pdf"));
  });
});
