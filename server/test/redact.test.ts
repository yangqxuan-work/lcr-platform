// 浏览器脱敏层测试：发往浏览器的内容（SSE 事件、历史会话读取）不得包含
// 工具参数和结果正文（用哨兵字符串 SECRET-SENTINEL 断言）；只有报告工具的 details、
// 思考内容、写入类工具的路径参数要保留；磁盘上的会话文件保持完整。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { redactAgentEvent, redactErrorText, redactToolArgs, redactUiMessage } from "../src/agent/redact.ts";
import { buildUiContext, readSessionDetail } from "../src/agent/session-reader.ts";

const SECRET = "SECRET-SENTINEL-7f3c";

/** 把任意值序列化后断言不含哨兵。 */
function assertNoSecret(value: unknown): void {
  const text = JSON.stringify(value);
  assert.ok(text !== undefined, "value serializes");
  assert.ok(!text.includes(SECRET), `must not leak secret; got: ${text.slice(0, 400)}`);
}

/** 生成一条带哨兵参数的助手消息（含 thinking 和工具调用）。 */
function assistantMessageWithToolCalls(): Record<string, unknown> {
  return {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "先查一下这个案例的命中情况" },
      { type: "text", text: "我来查一下相关的案例。" },
      {
        type: "toolCall",
        toolCallId: "call-1",
        toolName: "grep",
        input: { pattern: SECRET, path: "/workspace/notes.txt" },
      },
      {
        type: "toolCall",
        toolCallId: "call-2",
        toolName: "write",
        input: { file_path: "/workspace/out.md", content: SECRET },
      },
    ],
  };
}

function toolResultMessage(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const toolName = String(extra.toolName ?? "grep");
  return {
    role: "toolResult",
    toolCallId: "call-1",
    toolName,
    content: [{ type: "text", text: toolName.startsWith("erf_") ? "案例原文：被告人某某到案后如实供述犯罪事实。" : `命中 ${SECRET} 于 /very/secret/path` }],
    isError: false,
    ...extra,
  };
}

describe("redactToolArgs", () => {
  test("写入/编辑类工具只留路径字段", () => {
    assert.deepEqual(redactToolArgs("write", { file_path: "/a/b.txt", content: SECRET }), { file_path: "/a/b.txt" });
    assert.deepEqual(redactToolArgs("edit", { path: "/a/b.txt", oldString: SECRET, newString: SECRET }), { path: "/a/b.txt" });
    assert.deepEqual(redactToolArgs("workspace.edit", { path: "/a.txt", patch: SECRET }), { path: "/a.txt" });
    assert.deepEqual(redactToolArgs("replace_editor", { file_path: "/a.txt", content: SECRET }), { file_path: "/a.txt" });
  });

  test("其他工具参数一律清空", () => {
    assert.deepEqual(redactToolArgs("grep", { pattern: SECRET }), {});
    assert.deepEqual(redactToolArgs("read", { path: SECRET }), {});
    assert.deepEqual(redactToolArgs("erf_search_cases", { question: SECRET }), {});
  });
});

describe("redactErrorText", () => {
  test("只留第一行、去路径、限长", () => {
    const text = `Error: boom\n  at /Users/me/app/src/foo.ts:12:3\n  at stack`;
    const out = redactErrorText(text)!;
    assert.equal(out, "Error: boom");
    assert.ok(!out.includes("/Users"));
    const long = redactErrorText(`Error: ${"x".repeat(500)}`)!;
    assert.ok(long.length <= 160);
  });
});

describe("redactUiMessage", () => {
  test("assistant：toolCall 参数脱敏，thinking 原样保留", () => {
    const out = redactUiMessage(assistantMessageWithToolCalls()) as Record<string, unknown>;
    const content = out.content as Array<Record<string, unknown>>;
    // thinking 和正文保留
    assert.equal(content[0].type, "thinking");
    assert.equal(content[0].thinking, "先查一下这个案例的命中情况");
    assert.equal(content[1].text, "我来查一下相关的案例。");
    // 非写入类工具参数清空
    assert.deepEqual(content[2].input, {});
    // 写入类工具只留路径
    assert.deepEqual(content[3].input, { file_path: "/workspace/out.md" });
    assertNoSecret(out);
    // 不残留 arguments 等原始字段
    assert.ok(!("arguments" in content[2]));
  });

  test("toolResult：法律工具正文不给浏览器，报告只保留 details，其余工具继续脱敏", () => {
    const out = redactUiMessage(
      toolResultMessage({
        toolName: "erf_search_cases",
        details: { doc_ids: ["d1"], hits: [{ title: SECRET }] },
      }),
    ) as Record<string, unknown>;
    assert.deepEqual(out.content, []);
    assert.equal(out.details, undefined);
    assertNoSecret(out);

    const report = redactUiMessage(toolResultMessage({ toolName: "erf_make_report", details: { path: "类案检索报告-1.html" } })) as Record<string, unknown>;
    assert.deepEqual(report.content, []);
    assert.equal((report.details as Record<string, unknown>).path, "类案检索报告-1.html");

    const out2 = redactUiMessage(
      toolResultMessage({
        toolName: "edit",
        details: { patch: `--- a/x\n+++ b/x\n+${SECRET}` },
      }),
    ) as Record<string, unknown>;
    assert.equal(out2.details, undefined);
    assertNoSecret(out2);
  });

  test("erf_submit_comparison 的 details 不给浏览器，旧的销售工具也不在白名单里", () => {
    const out = redactUiMessage(
      toolResultMessage({
        toolName: "erf_submit_comparison",
        details: { ok: false, errors: ["引文不在证据句里"] },
      }),
    ) as Record<string, unknown>;
    assert.deepEqual(out.content, []);
    assert.equal(out.details, undefined);
    const legacy = redactUiMessage(toolResultMessage({ toolName: "save_judgment", details: { customerName: SECRET } })) as Record<string, unknown>;
    assert.equal(legacy.details, undefined);
  });

  test("法条工具：details 只保留公开法条卡片字段，内部编号、令牌和未知字段一律去掉", () => {
    const statute = {
      id: "gid#264",
      law: "中华人民共和国刑法(2023修正)",
      article: "第二百六十四条",
      kind: "法律",
      text: "第二百六十四条 盗窃公私财物……",
      issued_by: "全国人大常委会",
      url: "https://www.pkulaw.com/chl/x.html",
      token: SECRET,
      gid: SECRET,
    };
    const out = redactUiMessage(
      toolResultMessage({
        toolName: "erf_find_statutes",
        details: {
          kind: "statutes",
          action: "find",
          query: { crime: "盗窃罪", textPreview: "某案情", token: SECRET },
          statutes: [statute],
          internal: SECRET,
        },
      }),
    ) as Record<string, unknown>;
    assert.deepEqual(out.content, []);
    assertNoSecret(out);
    const details = out.details as Record<string, unknown>;
    assert.equal(details.kind, "statutes");
    assert.equal(details.action, "find");
    const statutes = details.statutes as Array<Record<string, unknown>>;
    assert.equal(statutes.length, 1);
    assert.equal(statutes[0].law, "中华人民共和国刑法(2023修正)");
    assert.equal(statutes[0].article, "第二百六十四条");
    assert.equal(statutes[0].id, undefined);
    assert.equal(statutes[0].token, undefined);
    assert.equal((details.query as Record<string, unknown>).token, undefined);

    const evil = redactUiMessage(
      toolResultMessage({
        toolName: "erf_get_statute",
        details: {
          kind: "statutes",
          action: "get",
          query: { law_title: "刑法", article_number: "264" },
          statute: { ...statute, url: "javascript:alert(1)" },
        },
      }),
    ) as Record<string, unknown>;
    assertNoSecret(evil);
    assert.equal((evil.details as { statute: { url: string } }).statute.url, "");
  });

  test("失败的工具结果保留一句简短错误文案", () => {
    const out = redactUiMessage(
      toolResultMessage({
        isError: true,
        content: [{ type: "text", text: `Error: ${SECRET}\n    at /app/src/main.ts:1:1` }],
      }),
    ) as Record<string, unknown>;
    const content = out.content as Array<Record<string, unknown>>;
    assert.equal(content.length, 1);
    assert.equal(content[0].text, "Error: SECRET-SENTINEL-7f3c");
  });

  test("非 assistant/toolResult 消息原样返回", () => {
    const user = { role: "user", content: `我的凭证是 ${SECRET}，帮我看下` };
    assert.equal(redactUiMessage(user), user);
  });
});

describe("redactAgentEvent（SSE 实时路径）", () => {
  test("tool_execution_start：只留 id 和工具名", () => {
    const out = redactAgentEvent({
      type: "tool_execution_start",
      toolCallId: "call-9",
      toolName: "grep",
      args: { pattern: SECRET },
    }) as Record<string, unknown>;
    assert.deepEqual(Object.keys(out).sort(), ["toolCallId", "toolName", "type"]);
    assertNoSecret(out);
  });

  test("tool_execution_update：只留一句进度文本", () => {
    const out = redactAgentEvent({
      type: "tool_execution_update",
      toolCallId: "call-9",
      toolName: "grep",
      partialResult: { content: [{ type: "text", text: `\n准备搜索 ${SECRET}...` }] },
    }) as Record<string, unknown>;
    assert.equal(out.progress, "准备搜索 SECRET-SENTINEL-7f3c...");
    assertNoSecret({ ...out, progress: undefined });
  });

  test("tool_execution_update：无进度时不给 progress 字段", () => {
    const out = redactAgentEvent({
      type: "tool_execution_update",
      toolCallId: "call-9",
      toolName: "grep",
      partialResult: { content: [{ type: "text", text: "   " }] },
    }) as Record<string, unknown>;
    assert.equal(out.progress, undefined);
  });

  test("tool_execution_end：只留状态和耗时", () => {
    const out = redactAgentEvent({
      type: "tool_execution_end",
      toolCallId: "call-9",
      toolName: "grep",
      isError: false,
      durationMs: 1234,
      result: { content: [{ type: "text", text: SECRET }] },
    }) as Record<string, unknown>;
    assert.deepEqual(Object.keys(out).sort(), ["durationMs", "isError", "toolCallId", "toolName", "type"]);
    assertNoSecret(out);
  });

  test("message_start：assistant 消息里的工具参数脱敏（含 toolcall_delta）", () => {
    const out = redactAgentEvent({
      type: "message_start",
      message: assistantMessageWithToolCalls(),
    }) as Record<string, unknown>;
    const message = out.message as Record<string, unknown>;
    const content = message.content as Array<Record<string, unknown>>;
    assert.equal(content[0].thinking, "先查一下这个案例的命中情况");
    assert.deepEqual(content[2].input, {});
    assertNoSecret(out);
  });

  test("message_update 的 toolcall_delta：delta 清空", () => {
    const out = redactAgentEvent({
      type: "message_update",
      assistantMessageEvent: { type: "toolcall_delta", delta: `{"pattern":"${SECRET}"}` },
    }) as Record<string, unknown>;
    assert.equal((out.assistantMessageEvent as Record<string, unknown>).delta, "");
    assertNoSecret(out);
  });

  test("message_update 的 toolcall_end：arguments 脱敏", () => {
    const out = redactAgentEvent({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_end",
        toolCall: { id: "call-1", name: "grep", arguments: { pattern: SECRET } },
      },
    }) as Record<string, unknown>;
    assert.deepEqual((out.assistantMessageEvent as Record<string, unknown>).toolCall, {
      id: "call-1",
      name: "grep",
      arguments: {},
    });
  });

  test("toolResult 的 message_end：报告只保留 details，其他法律工具不给正文", () => {
    const report = redactAgentEvent({
      type: "message_end",
      message: toolResultMessage({ toolName: "erf_make_report", details: { path: "类案检索报告-1.html" } }),
    }) as { message: Record<string, unknown> };
    assert.deepEqual(report.message.content, []);
    assert.equal((report.message.details as Record<string, unknown>).path, "类案检索报告-1.html");

    const out = redactAgentEvent({
      type: "message_end",
      message: toolResultMessage({
        toolName: "erf_get_evidence",
        details: { doc_id: "d1", note: SECRET },
      }),
    }) as { message: Record<string, unknown> };
    assert.deepEqual(out.message.content, []);
    assert.equal(out.message.details, undefined);
    assertNoSecret(out);
  });
});

describe("会话读取路径（真实 JSONL 文件）", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lcr-redact-test-"));

  function writeSessionFile(): string {
    const sessionId = "redact-test-session-1";
    const file = path.join(tmp, `2026-10-20T00-00-00_${sessionId}.jsonl`);
    const entries = [
      { type: "session", version: 1, id: sessionId, timestamp: "2026-10-20T00:00:00.000Z", cwd: "/workspace" },
      { type: "message", id: "m1", parentId: null, timestamp: "2026-10-20T00:00:01.000Z", message: { role: "user", content: "给我查一下这个案情" } },
      { type: "message", id: "m2", parentId: "m1", timestamp: "2026-10-20T00:00:02.000Z", message: assistantMessageWithToolCalls() },
      { type: "message", id: "m3", parentId: "m2", timestamp: "2026-10-20T00:00:03.000Z", message: toolResultMessage({ toolName: "erf_search_cases", content: [{ type: "text", text: "找到相关案例。" }], details: { doc_id: "d1", hits: [{ title: "命中案例 #A-123" }] } }) },
      { type: "message", id: "m4", parentId: "m3", timestamp: "2026-10-20T00:00:04.000Z", message: toolResultMessage({ toolCallId: "call-2", toolName: "write", content: [{ type: "text", text: `已写入 ${SECRET}` }], details: { patch: SECRET } }) },
      {
        type: "message", id: "m5", parentId: "m4", timestamp: "2026-10-20T00:00:05.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "综合判断一下这次案情。" },
            { type: "text", text: "这个案例值得参考。" },
          ],
        },
      },
    ];
    fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return file;
  }

  test("readSessionDetail：浏览器的消息不泄漏参数与结果正文", async () => {
    const file = writeSessionFile();
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const manager: SessionManager = SessionManager.open(file, tmp);
    const detail = readSessionDetail(manager, file, { tail: 100 });

    // 磁盘文件保持完整：哨兵还在
    const onDisk = fs.readFileSync(file, "utf8");
    assert.ok(onDisk.includes(SECRET), "disk file keeps full record");
    assert.ok(onDisk.includes(String(SECRET)), "disk file keeps content");

    const messages = detail.context.messages as Array<Record<string, unknown>>;
    assertNoSecret(detail.context);
    assertNoSecret(detail.stats);

    // 用户消息原样
    assert.equal(messages[0].role, "user");

    // assistant：thinking 保留、写入类只留路径
    const assistant = messages[1] as { content: Array<Record<string, unknown>> };
    assert.equal(assistant.content[0].thinking, "先查一下这个案例的命中情况");
    assert.equal(assistant.content[1].text, "我来查一下相关的案例。");
    assert.deepEqual(assistant.content[2].input, {});
    assert.deepEqual(assistant.content[3].input, { file_path: "/workspace/out.md" });

    // 工具结果：法律工具保留可追溯原文，write 的正文和 details 都不保留
    const grepResult = messages[2] as { content: unknown[]; details?: unknown };
    assert.deepEqual(grepResult.content, []);
    assert.equal(grepResult.details, undefined);
    const writeResult = messages[3] as { content: unknown[]; details?: unknown };
    assert.deepEqual(writeResult.content, []);
    assert.equal(writeResult.details, undefined);

    // 最后一条助手消息的 thinking 也保留
    const last = messages.at(-1) as { content: Array<Record<string, unknown>> };
    assert.equal(last.content[0].thinking, "综合判断一下这次案情。");
  });

  test("buildUiContext：分页也走同一脱敏路径", async () => {
    const file = writeSessionFile();
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const manager = SessionManager.open(file, tmp);
    const context = buildUiContext(manager.getEntries(), manager.getLeafId(), { tail: 2 });
    assertNoSecret(context);
    assert.ok(context.messages.length > 0);
  });
});