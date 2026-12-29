import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { after, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildApp } from "../src/app.ts";
import { hashPassword } from "../src/auth/crypto.ts";
import { SESSION_COOKIE } from "../src/auth/routes.ts";
import { insertUser } from "../src/auth/store.ts";
import { loadConfig, type ServerConfig } from "../src/config.ts";
import { openDatabase, type Database } from "../src/db.ts";
import type { AgentEventLike } from "../src/agent/wire.ts";
import { ChatAuditStore } from "../src/audit/maintenance.ts";
import { ChatAuditRecorder } from "../src/audit/recorder.ts";
import { MAX_STRING_LEN, sanitizeString } from "../src/audit/sanitize.ts";

const PASSWORD = "correct-horse-battery";
const ORIGIN = "http://localhost";

const opened: { app: FastifyInstance; db: Database }[] = [];
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-chat-audit-"));
const systemDir = path.join(tmpRoot, "system");
const usersDir = path.join(tmpRoot, "users");
fs.mkdirSync(systemDir, { recursive: true });
fs.mkdirSync(usersDir, { recursive: true });

const db: Database = openDatabase(":memory:");
const auditDir = path.join(systemDir, "audit");
const store = new ChatAuditStore({ db, auditDir });

after(async () => {
  for (const { app } of opened) {
    await app.close();
  }
  db.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function bodyEntries(sessionId: string, startedAt: number): { seq: number; at: number; event: Record<string, unknown> }[] {
  const month = `${new Date(startedAt).getFullYear()}-${String(new Date(startedAt).getMonth() + 1).padStart(2, "0")}`;
  const raw = zlib.gunzipSync(fs.readFileSync(path.join(auditDir, month, `${sessionId}.jsonl.gz`))).toString("utf8");
  return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function recorderFor(sessionId: string, now?: () => Date): ChatAuditRecorder {
  return store.createRecorder({
    userId: "u_test",
    sessionId,
    workspaceDir: path.join(usersDir, "u_test", "workspace"),
    intakeDir: path.join(usersDir, "u_test", "workspace", "intake"),
    staticDirs: [path.join(systemDir, "skill")],
  });
}

const NOW = (): Date => new Date(2026, 9, 20, 10, 0, 0);

// recorderFor 没有把 NOW 传给录音器，正文落在"当前月份"的目录里，所以路径按当前月份算，不能写死。
function thisMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// 脱敏规则
// ---------------------------------------------------------------------------

describe("对话审计脱敏", () => {
  test("手机号：前 3 后 4", () => {
    assert.equal(sanitizeString("联系 13812345678 或 15901234567"), "联系 138****5678 或 159****4567");
  });

  test("身份证号：前 3 后 2", () => {
    assert.equal(sanitizeString("证件 11010119900307123X"), "证件 110***********3X");
    assert.equal(sanitizeString("证件 110101199003071234"), "证件 110***********34");
  });

  test("银行卡：过 Luhn 的 13~19 位只留后 4", () => {
    // 6222020202020209（16 位，Luhn 通过）
    assert.match(sanitizeString("卡号 6222020202020209"), /卡号 \*{4} 0209/);
    // 带空格的卡号
    assert.match(sanitizeString("卡号 6222 0202 0202 0209"), /卡号 \*{4} 0209/);
    // 不过 Luhn 的不动
    assert.ok(sanitizeString("1234567890123456").includes("1234567890123456"));
  });

  test("密钥：sk-、Bearer、key=value、私钥块", () => {
    assert.doesNotMatch(sanitizeString("key 是 sk-abcdefghijklmnop"), /sk-abcdefghijklmnop/);
    assert.doesNotMatch(sanitizeString("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def"), /eyJhbGciOiJIUzI1NiJ9/);
    assert.doesNotMatch(sanitizeString("api_key=abcd1234efgh5678 密码=hunter2"), /hunter2/);
    const key = ["-----BEGIN RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEA", "-----END RSA PRIVATE KEY-----"].join("\n");
    assert.doesNotMatch(sanitizeString(key), /MIIEowIBAAKCAQEA/);
  });

  test("邮箱局部不掩码；长字符串截断", () => {
    assert.equal(sanitizeString("发到 13812345678@example.com"), "发到 138****5678@example.com");
    assert.equal(sanitizeString("sales.wang@example.com"), "sales.wang@example.com");
    const long = "x".repeat(MAX_STRING_LEN + 100);
    const out = sanitizeString(long);
    assert.ok(out.length <= MAX_STRING_LEN);
    assert.match(out, /已截断/);
  });
});

// ---------------------------------------------------------------------------
// 录音器：元数据 + gz 正文
// ---------------------------------------------------------------------------

describe("对话审计录音器", () => {
  test("记录元数据和正文，多次 flush 后正文可读，且正文在用户目录之外", async () => {
    const sessionId = "sess_demo_01";
    const rec = recorderFor(sessionId, NOW);
    rec.start();
    rec.onUserPrompt("当事人电话 13812345678，邮箱 a@b.com", []);
    rec.onEvent({ type: "agent_start" } as AgentEventLike);
    rec.onEvent({ type: "tool_execution_start", toolCallId: "t1", toolName: "erf_search_cases", args: { text: "盗窃" } } as AgentEventLike);
    rec.onEvent({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "erf_search_cases",
      isError: false,
      durationMs: 12,
      result: { content: [{ type: "text", text: "命中 1 个案例" }], details: { doc_ids: ["d1"] } },
    } as AgentEventLike);
    rec.onEvent({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "我看看案例。" },
          { type: "thinking", thinking: "分析一下" },
          { type: "toolCall", id: "t1", name: "erf_search_cases", input: { text: "盗窃" } },
        ],
      },
    } as AgentEventLike);
    rec.onEvent({ type: "agent_end", messages: [] } as AgentEventLike);
    rec.onEvent({ type: "prompt_error", errorMessage: "模型超时了" } as AgentEventLike);
    await rec.flush();
    // 再追加一轮，验证多次 flush 追加的 gzip 成员都能读回。
    rec.onUserPrompt("第二句：预算 50 万元", []);
    rec.onEvent({ type: "agent_start" } as AgentEventLike);
    rec.onEvent({ type: "tool_execution_start", toolCallId: "t2", toolName: "erf_get_evidence", args: { doc_id: "d1" } } as AgentEventLike);
    rec.onEvent({
      type: "tool_execution_end",
      toolCallId: "t2",
      toolName: "erf_get_evidence",
      isError: false,
      durationMs: 5,
      result: { content: [{ type: "text", text: "d1 的证据句" }], details: { doc_id: "d1" } },
    } as AgentEventLike);
    rec.onEvent({ type: "agent_end", messages: [] } as AgentEventLike);
    await rec.close();

    const session = db.prepare("SELECT * FROM chat_audit_sessions WHERE session_id = ?").get(sessionId) as Record<string, unknown>;
    assert.ok(session);
    assert.equal(session.prompt_count, 2);
    assert.equal(session.tool_call_count, 2);
    assert.equal(session.error_count, 1);
    assert.equal(session.status, "error");
    assert.deepEqual(JSON.parse(String(session.tool_names)), ["erf_get_evidence", "erf_search_cases"]);
    assert.deepEqual(JSON.parse(String(session.case_files)), ["d1"]);
    assert.equal(session.body_available, 1);

    const kinds = (db.prepare("SELECT kind FROM chat_audit_events WHERE session_id = ? ORDER BY seq").all(sessionId) as { kind: string }[]).map((r) => r.kind);
    assert.deepEqual(kinds, ["prompt", "tool", "assistant", "error", "prompt", "tool"]);

    const file = path.join(auditDir, thisMonth(), `${sessionId}.jsonl.gz`);
    assert.ok(fs.existsSync(file), "正文文件应存在");
    assert.ok(!file.startsWith(usersDir + path.sep), "正文不能在用户目录里");

    const entries = bodyEntries(sessionId, Date.now());
    assert.equal(entries.length, 12);
    assert.deepEqual(entries.map((e) => e.seq), entries.map((_, i) => i));
    const userPrompt = entries[0].event as Record<string, unknown>;
    assert.equal(userPrompt.type, "user_prompt");
    assert.match(String(userPrompt.text), /138\*\*\*\*5678/);
    assert.match(String(userPrompt.text), /a@b\.com/);
    const assistant = entries.find((e) => (e.event as Record<string, unknown>).type === "message_end")!;
    assert.deepEqual(Object.keys(assistant.event).sort(), ["message", "type"]);
    const summary = (db.prepare("SELECT summary FROM chat_audit_events WHERE session_id = ? AND kind = 'assistant'").get(sessionId) as { summary: string }).summary;
    assert.equal(summary, "我看看案例。");
  });

  test("正文文件路径不在用户目录内", async () => {
    const rec = recorderFor("sess_path_01", NOW);
    rec.start();
    rec.onUserPrompt("hi", []);
    await rec.close();
    const file = path.join(auditDir, thisMonth(), "sess_path_01.jsonl.gz");
    assert.ok(fs.existsSync(file));
    assert.ok(!path.resolve(file).startsWith(path.resolve(usersDir) + path.sep));
  });
});

// ---------------------------------------------------------------------------
// 保留期清理
// ---------------------------------------------------------------------------

describe("对话审计保留期", () => {
  test("过期正文被删除，元数据与聚合保留，lastPurgeAt 落库", async () => {
    const now = new Date(2026, 9, 20, 12, 0, 0);
    const oldStore = new ChatAuditStore({ db, auditDir, now: () => now });
    const oldSession = "sess_old_01";
    const oldStartedAt = new Date(2026, 1, 10).getTime();
    const raw = zlib.gzipSync('{"seq":0,"at":1770000000000,"event":{"type":"agent_start"}}\n');
    const oldDir = path.join(auditDir, "2026-02");
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, `${oldSession}.jsonl.gz`), raw);
    // 直接在库中造一条 2 月开始的历史会话（录音器只写当前时刻）。
    db.prepare("INSERT INTO chat_audit_sessions (session_id, user_id, started_at, last_at, status) VALUES (?, ?, ?, ?, 'ok')")
      .run(oldSession, "u_test", oldStartedAt, oldStartedAt);

    const removed = await oldStore.purgeOld();
    assert.equal(removed, 1);
    assert.ok(!fs.existsSync(path.join(oldDir, `${oldSession}.jsonl.gz`)));
    const row = db.prepare("SELECT * FROM chat_audit_sessions WHERE session_id = ?").get(oldSession) as Record<string, unknown>;
    assert.equal(row.body_available, 0, "正文清掉后 body_available 应为 0");
    assert.ok(row, "元数据行应保留");
    assert.equal(oldStore.lastPurgeAt, now.getTime());
  });
});

// ---------------------------------------------------------------------------
// 管理接口
// ---------------------------------------------------------------------------

describe("对话审计管理接口", () => {
  async function setupApp() {
    // 每个用例一个独立内存库和独立审计目录，避免相互污染。
    const localDb = openDatabase(":memory:");
    const localSystem = fs.mkdtempSync(path.join(tmpRoot, "sys-"));
    const localUsers = fs.mkdtempSync(path.join(tmpRoot, "users-"));
    const localAuditDir = path.join(localSystem, "audit");
    const localStore = new ChatAuditStore({ db: localDb, auditDir: localAuditDir });
    const app = await buildApp({
      db: localDb,
      config: {
        ...loadConfig({}),
        webDistDir: "/nonexistent",
        adminDistDir: "/nonexistent",
        systemDir: localSystem,
        usersDir: localUsers,
      },
    });
    opened.push({ app, db: localDb });
    const admin = await insertUser(localDb, { email: "audit-admin@example.com", displayName: "审计管理员", passwordHash: await hashPassword(PASSWORD), role: "admin", status: "active" });
    const sales = await insertUser(localDb, { email: "sales@example.com", displayName: "销售", passwordHash: await hashPassword(PASSWORD), role: "user", status: "active" });
    const login = async (email: string) => {
      const response = await call(app, { method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD } });
      assert.equal(response.statusCode, 200, response.body);
      return response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)!.value;
    };
    return { app, db: localDb, store: localStore, sales, adminCookie: await login(admin.email), salesCookie: await login(sales.email) };
  }

  const call = (app: FastifyInstance, options: InjectOptions & { cookie?: string }) => {
    const { cookie, headers, ...rest } = options;
    return app.inject({ ...rest, headers: { origin: ORIGIN, ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...headers } });
  };

  /** 用录音器造三段真实场景数据（开始时间是前天、昨天、今天的 9 点，统计接口按"最近 N 天"算，写死日期会随时间过期）。 */
  async function loadScenario(storeFor: ChatAuditStore, userId: string): Promise<string[]> {
    const sessions = ["sess_route_01", "sess_route_02", "sess_route_03"];
    for (let i = 0; i < sessions.length; i++) {
      const today = new Date();
      const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 2 + i, 9, 0, 0);
      const rec = storeFor.createRecorder({
        userId,
        sessionId: sessions[i],
        now: () => start,
        workspaceDir: path.join(usersDir, "u_test", "workspace"),
        intakeDir: path.join(usersDir, "u_test", "workspace", "intake"),
        staticDirs: [],
      });
      rec.start();
      rec.onUserPrompt(`第 ${i + 1} 个案情：当事人电话 13812345678`, []);
      rec.onEvent({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "erf_search_cases", args: { text: "盗窃" } } as AgentEventLike);
      rec.onEvent({
        type: "tool_execution_end",
        toolCallId: `t${i}`,
        toolName: "erf_search_cases",
        isError: false,
        durationMs: 3,
        result: { content: [{ type: "text", text: "命中" }], details: { doc_ids: [`案例${i}`] } },
      } as AgentEventLike);
      rec.onEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `回复 ${i + 1}` }] } } as AgentEventLike);
      rec.onEvent({ type: "agent_end", messages: [] } as AgentEventLike);
      if (i === 1) rec.onEvent({ type: "prompt_error", errorMessage: "超时" } as AgentEventLike);
      await rec.close();
    }
    return sessions;
  }

  test("非管理员 403", async () => {
    const { app, salesCookie } = await setupApp();
    const response = await call(app, { method: "GET", url: "/api/admin/chat-audit/sessions", cookie: salesCookie });
    assert.equal(response.statusCode, 403);
    assert.deepEqual(response.json(), { error: "forbidden" });
  });

  test("列表、筛选、游标分页、详情", async () => {
    const { app, store, sales, adminCookie } = await setupApp();
    await loadScenario(store, sales.id);
    const list = await call(app, { method: "GET", url: "/api/admin/chat-audit/sessions", cookie: adminCookie });
    assert.equal(list.statusCode, 200, list.body);
    const body = list.json();
    assert.equal(body.items.length, 3);
    assert.equal(body.nextCursor, null);
    assert.equal(body.items[0].userEmail, "sales@example.com");
    assert.deepEqual(body.items[0].toolNames, ["erf_search_cases"]);
    assert.deepEqual(body.items[0].caseFiles, ["案例2"]);

    const filtered = await call(app, { method: "GET", url: "/api/admin/chat-audit/sessions?status=error", cookie: adminCookie });
    assert.equal(filtered.json().items.length, 1);
    assert.equal(filtered.json().items[0].sessionId, "sess_route_02");
    const byTool = await call(app, { method: "GET", url: "/api/admin/chat-audit/sessions?tool=erf_search_cases&caseFile=案例0", cookie: adminCookie });
    assert.equal(byTool.json().items.length, 1);

    const page1 = await call(app, { method: "GET", url: "/api/admin/chat-audit/sessions?limit=2", cookie: adminCookie });
    assert.equal(page1.json().items.length, 2);
    const cursor = page1.json().nextCursor as string;
    assert.ok(cursor);
    const page2 = await call(app, { method: "GET", url: `/api/admin/chat-audit/sessions?limit=2&cursor=${encodeURIComponent(cursor)}`, cookie: adminCookie });
    assert.equal(page2.json().items.length, 1);
    assert.equal(page2.json().items[0].sessionId, "sess_route_01");
    assert.notEqual(page2.json().items[0].sessionId, page1.json().items[0].sessionId);

    const badCursor = await call(app, { method: "GET", url: "/api/admin/chat-audit/sessions?cursor=not-a-cursor", cookie: adminCookie });
    assert.equal(badCursor.statusCode, 400);

    const detail = await call(app, { method: "GET", url: "/api/admin/chat-audit/sessions/sess_route_01", cookie: adminCookie });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().session.sessionId, "sess_route_01");
    assert.ok(detail.json().events.length > 0);
    const missing = await call(app, { method: "GET", url: "/api/admin/chat-audit/sessions/nope", cookie: adminCookie });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error, "chat_audit_not_found");
  });

  test("正文读取：分页、越界 id、过期 410、读一次记一次审计", async () => {
    const { app, db, store, sales, adminCookie } = await setupApp();
    const [s1, s2, s3] = await loadScenario(store, sales.id);
    const body = await call(app, { method: "GET", url: `/api/admin/chat-audit/sessions/${s1}/body`, cookie: adminCookie });
    assert.equal(body.statusCode, 200, body.body);
    const json = body.json();
    assert.ok(json.total >= 5);
    assert.equal(json.entries.length, json.total);
    assert.equal(json.nextOffset, null);
    const paged = await call(app, { method: "GET", url: `/api/admin/chat-audit/sessions/${s1}/body?offset=1&limit=2`, cookie: adminCookie });
    assert.equal(paged.json().entries.length, 2);
    assert.equal(paged.json().nextOffset, 3);
    const first = await call(app, { method: "GET", url: `/api/admin/chat-audit/sessions/${s1}/body?offset=0&limit=1`, cookie: adminCookie });
    assert.match(JSON.stringify(first.json()), /138\*\*\*\*5678/);

    // 越界/编码穿越的 id 一律 400/404，不会读到文件。
    for (const id of ["..%2F..%2Fx", "..%2F..%2Fetc%2Fpasswd"]) {
      const traversal = await call(app, { method: "GET", url: `/api/admin/chat-audit/sessions/${id}/body`, cookie: adminCookie });
      assert.equal(traversal.statusCode, 400, id);
    }

    // 已清理的正文 → 410。
    const expired = s2;
    db.prepare("UPDATE chat_audit_sessions SET body_available = 0 WHERE session_id = ?").run(expired);
    const gone = await call(app, { method: "GET", url: `/api/admin/chat-audit/sessions/${expired}/body`, cookie: adminCookie });
    assert.equal(gone.statusCode, 410);
    assert.equal(gone.json().error, "chat_audit_body_expired");

    const auditRows = db.prepare("SELECT type, detail FROM audit_events WHERE type = 'admin.chat_audit.view'").all() as { type: string; detail: string }[];
    assert.equal(auditRows.length, 4); // 全文 + 分页 + 分页 + offset=0 再读一次
    assert.deepEqual(JSON.parse(auditRows[0].detail), { sessionId: s1 });

    void s3;
  });

  test("stats", async () => {
    const { app, store, sales, adminCookie } = await setupApp();
    await loadScenario(store, sales.id);
    const stats = await call(app, { method: "GET", url: "/api/admin/chat-audit/stats?days=7", cookie: adminCookie });
    assert.equal(stats.statusCode, 200, stats.body);
    const stat = stats.json();
    assert.equal(stat.retentionDays, 180);
    assert.equal(stat.daily.length, 3);
    assert.ok(stat.daily.every((d: { sessions: number }) => d.sessions === 1));
    assert.equal(stat.daily[0].prompts, 1);
    assert.equal(stat.daily[1].errors, 1);
    assert.ok(stat.totalBodyBytes > 0);
  });
});

// ---------------------------------------------------------------------------
// 存储量测量：40 轮真实形状的会话
// ---------------------------------------------------------------------------

describe("对话审计存储量", () => {
  test("40 轮会话：raw vs gz", async () => {
    const sessionId = "sess_measure_01";
    const rec = recorderFor(sessionId, NOW);
    rec.start();
    for (let i = 0; i < 40; i++) {
      rec.onUserPrompt(`第 ${i + 1} 轮：被告人张某盗走 3000 元，联系人李工，电话 13812345678。`, []);
      rec.onEvent({ type: "agent_start" } as AgentEventLike);
      rec.onEvent({ type: "tool_execution_start", toolCallId: `tc${i}`, toolName: "erf_search_cases", args: { text: "盗窃", mode: "free" } } as AgentEventLike);
      rec.onEvent({
        type: "tool_execution_end",
        toolCallId: `tc${i}`,
        toolName: "erf_search_cases",
        isError: false,
        durationMs: 15 + i,
        result: {
          content: [{ type: "text", text: `找到 1 个相关案例。\n1. 案例 d1《李某盗窃案》 高度相关。` }],
          details: { doc_ids: [`d${i % 7}`] },
        },
      } as AgentEventLike);
      rec.onEvent({ type: "message_end", message: { role: "toolResult", toolCallId: `tc${i}`, content: [{ type: "text", text: "如上" }] } } as AgentEventLike);
      rec.onEvent({
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: `好的，第 ${i + 1} 轮我梳理一下：案情涉及 3000 元，"${"证据".repeat(120)}"。` },
            { type: "thinking", thinking: `先看命中依据再下结论，回忆一下案例库：${"案例".repeat(80)}` },
            { type: "toolCall", id: `tc${i}`, name: "erf_search_cases", input: { text: "盗窃" } },
          ],
        },
      } as AgentEventLike);
      rec.onEvent({ type: "agent_end", messages: [] } as AgentEventLike);
    }
    await rec.close();

    const file = path.join(auditDir, thisMonth(), `${sessionId}.jsonl.gz`);
    const gzBytes = fs.statSync(file).size;
    const rawBytes = zlib.gunzipSync(fs.readFileSync(file)).length;
    const entries = bodyEntries(sessionId, Date.now());
    assert.equal(entries.length, 40 * 7);
    console.log(`[审计测量] 40 轮会话：原始 ${rawBytes} 字节，gz ${gzBytes} 字节，压缩比 ${(gzBytes / rawBytes).toFixed(2)}`);
  });
});