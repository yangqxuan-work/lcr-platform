import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { PkulawUnavailable } from "../src/pkulaw/client.ts";
import { renderReport } from "../src/legal/report.ts";
import { ERF_FIND_STATUTES_TOOL_NAME, ERF_GET_STATUTE_TOOL_NAME, ERF_VERIFY_STATUTES_TOOL_NAME, createStatuteTools } from "../src/legal/statute-tools.ts";
import { LegalSessionState } from "../src/legal/tools.ts";
import { QUERY_TEXT } from "./fake-erf.ts";
import { FAKE_TOKEN, THEFT_264, THEFT_JUDICIAL, createFakePkulaw, type FakePkulaw } from "./fake-pkulaw.ts";

type Run = (name: string, params: object) => Promise<string>;

function toolRunner(pkulaw: FakePkulaw, state = new LegalSessionState()): { run: Run; state: LegalSessionState } {
  const tools = createStatuteTools({ pkulaw, state }) as unknown as (ToolDefinition & { execute: (id: string, params: object) => Promise<{ content: { text: string }[] }> })[];
  const run: Run = async (name, params) => {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, name);
    const result = await tool.execute("call-1", params);
    return result.content.map((part) => part.text).join("\n");
  };
  return { run, state };
}

describe("法条工具", () => {
  test("三个工具的名字都以 erf_ 开头", () => {
    for (const name of [ERF_FIND_STATUTES_TOOL_NAME, ERF_GET_STATUTE_TOOL_NAME, ERF_VERIFY_STATUTES_TOOL_NAME]) assert.match(name, /^erf_/);
  });

  test("find：默认用本次检索的案情，带罪名提示；结果有条文和链接，没有内部字段", async () => {
    const pkulaw = createFakePkulaw();
    const state = new LegalSessionState();
    state.queryText = QUERY_TEXT;
    const { run } = toolRunner(pkulaw, state);
    const text = await run(ERF_FIND_STATUTES_TOOL_NAME, { crime: "盗窃罪" });
    assert.deepEqual(pkulaw.searches.map((search) => search.query), ["盗窃罪", `盗窃罪 ${QUERY_TEXT}`]);
    assert.match(text, /《中华人民共和国刑法\(2023修正\)》第二百六十四条（法律，现行有效）/);
    assert.ok(text.includes(THEFT_264.text));
    assert.ok(text.includes("https://www.pkulaw.com/"));
    assert.match(text, /候选，未核验/);
    assert.doesNotMatch(text, /gid|token|积分|score/i);
    assert.equal(state.verifiedStatutes.size, 0);
  });

  test("find：没有案情也没传 text 时报错；没查到时提示不要凭记忆写", async () => {
    await assert.rejects(toolRunner(createFakePkulaw()).run(ERF_FIND_STATUTES_TOOL_NAME, {}), /先检索/);
    const text = await toolRunner(createFakePkulaw([])).run(ERF_FIND_STATUTES_TOOL_NAME, { text: "某案情事实" });
    assert.match(text, /不要凭记忆/);
  });

  test("get：查到返回原文，查不到告诉模型不要引用", async () => {
    const { run } = toolRunner(createFakePkulaw());
    const found = await run(ERF_GET_STATUTE_TOOL_NAME, { law_title: "刑法", article_number: "第二百六十四条" });
    assert.ok(found.includes(THEFT_264.text));
    const missing = await run(ERF_GET_STATUTE_TOOL_NAME, { law_title: "刑法", article_number: "第九百九十九条" });
    assert.match(missing, /没有查到/);
    assert.match(missing, /不要引用/);
  });

  test("verify：通过的存进会话，没通过的带原因且不存", async () => {
    const pkulaw = createFakePkulaw();
    const { run, state } = toolRunner(pkulaw);
    const text = await run(ERF_VERIFY_STATUTES_TOOL_NAME, {
      citations: [
        { law_title: "中华人民共和国刑法", article_number: "第二百六十四条" },
        { law_title: "中华人民共和国刑法", article_number: "第九百九十九条" },
      ],
    });
    assert.match(text, /✓ 核验通过：《中华人民共和国刑法\(2023修正\)》第二百六十四条/);
    assert.match(text, /✗ 未通过：「中华人民共和国刑法」第九百九十九条。未找到/);
    assert.match(text, /有 1 条没有通过，不能写进回答/);
    assert.deepEqual([...state.verifiedStatutes.values()].map((s) => s.article), ["第二百六十四条"]);
    assert.deepEqual(pkulaw.verifies[0], [
      { law_title: "中华人民共和国刑法", article_number: "第二百六十四条" },
      { law_title: "中华人民共和国刑法", article_number: "第九百九十九条" },
    ]);
  });

  test("服务不可用时抛出不含细节的一句话，不带 Token", async () => {
    const pkulaw = createFakePkulaw();
    pkulaw.failWith = new PkulawUnavailable("network");
    const { run } = toolRunner(pkulaw);
    for (const [name, params] of [
      [ERF_FIND_STATUTES_TOOL_NAME, { text: "某案情事实" }],
      [ERF_GET_STATUTE_TOOL_NAME, { law_title: "刑法", article_number: "264" }],
      [ERF_VERIFY_STATUTES_TOOL_NAME, { citations: [{ law_title: "刑法", article_number: "第二百六十四条" }] }],
    ] as const) {
      await assert.rejects(run(name, params), (error: unknown) => error instanceof Error && /法条服务暂时不可用/.test(error.message) && !error.message.includes(FAKE_TOKEN));
    }
  });
});

describe("报告里的法条", () => {
  const base = {
    title: "类案检索报告",
    generatedAt: new Date("2026-11-16T10:30:00Z"),
    queryText: QUERY_TEXT,
    submission: { summary: "说明", comparisons: [] },
    docs: new Map(),
  };

  test("只写核验通过的法条，带法规名、条号、原文和北大法宝链接", () => {
    const html = renderReport({ ...base, statutes: [THEFT_264] });
    assert.match(html, /法条查证（北大法宝）/);
    assert.ok(html.includes("《中华人民共和国刑法(2023修正)》第二百六十四条"));
    assert.ok(html.includes(THEFT_264.text));
    assert.ok(html.includes(`href="${THEFT_264.url}"`));
  });

  test("没有法条就没有这一节；条文和非北大法宝链接会被转义或丢弃", () => {
    assert.doesNotMatch(renderReport(base), /法条查证（北大法宝）/);
    assert.doesNotMatch(renderReport({ ...base, statutes: [] }), /法条查证（北大法宝）/);
    const evil = { ...THEFT_264, text: "<script>alert(1)</script>", url: "javascript:alert(1)" };
    const html = renderReport({ ...base, statutes: [evil] });
    assert.ok(!html.includes("<script>alert"));
    assert.ok(!html.includes("javascript:"));
  });
});
