import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { PkulawUnavailable, createPkulawClient, parseRpcBody } from "../src/pkulaw/client.ts";
import { MAX_STATUTES, statuteQuery, toStatutes } from "../src/pkulaw/present.ts";
import { FAKE_TOKEN, THEFT_264, THEFT_JUDICIAL, article, createFakeMcp, writeConfig, type FakeMcpOptions } from "./fake-pkulaw.ts";

function make(options: FakeMcpOptions = {}, extra: { maxCallsPerHour?: number; now?: () => number; configFile?: string } = {}) {
  const mcp = createFakeMcp(options);
  const client = createPkulawClient({
    configFile: extra.configFile ?? writeConfig(),
    maxCallsPerHour: extra.maxCallsPerHour ?? 100,
    fetchImpl: mcp.fetch,
    ...(extra.now ? { now: extra.now } : {}),
  });
  return { mcp, client };
}

describe("北大法宝配置", () => {
  test("没设置文件就是关闭，次数默认 300", () => {
    const config = loadConfig({});
    assert.equal(config.pkulawConfigFile, null);
    assert.equal(config.pkulawMaxCallsPerHour, 300);
  });
  test("设置后取绝对路径和次数；次数不是正整数时报错", () => {
    const config = loadConfig({ LCR_PKULAW_CONFIG: "/tmp/p.json", LCR_PKULAW_MAX_CALLS_PER_HOUR: "50" });
    assert.equal(config.pkulawConfigFile, "/tmp/p.json");
    assert.equal(config.pkulawMaxCallsPerHour, 50);
    assert.throws(() => loadConfig({ LCR_PKULAW_MAX_CALLS_PER_HOUR: "0" }), /LCR_PKULAW_MAX_CALLS_PER_HOUR/);
    assert.equal(loadConfig({ LCR_PKULAW_CONFIG: "  " }).pkulawConfigFile, null);
  });
});

describe("MCP 客户端", () => {
  test("只初始化一次、带会话号和 Authorization；JSON 和 SSE 都能解析", async () => {
    for (const sse of [false, true]) {
      const { mcp, client } = make({ sse });
      const first = await client.searchArticles("盗窃 数额较大");
      await client.searchArticles("入户盗窃");
      assert.equal(mcp.inits, 1, `sse=${sse}`);
      assert.deepEqual(mcp.requests.map((r) => r.method), ["initialize", "notifications/initialized", "tools/call", "tools/call"]);
      const call = mcp.requests[2]!;
      assert.equal(call.headers["mcp-session-id"], "s1");
      assert.equal(call.headers.Authorization, `Bearer ${FAKE_TOKEN}`);
      assert.deepEqual(call.args, { query_text: "盗窃 数额较大", size: 12, timeliness: "现行有效", library: "中央" });
      assert.equal(first.length, 1);
      assert.equal(first[0]!.law, "中华人民共和国刑法(2023修正)");
      assert.equal(first[0]!.article, "第二百六十四条");
      assert.equal(first[0]!.kind, "法律");
      assert.equal(first[0]!.status, "现行有效");
      assert.match(first[0]!.url, /^https:\/\/www\.pkulaw\.com\//);
    }
  });

  test("会话被服务端拒绝时重新初始化并重试一次", async () => {
    const { mcp, client } = make({ expireSessionOnce: true });
    const result = await client.searchArticles("盗窃");
    assert.equal(result.length, 1);
    assert.equal(mcp.inits, 2);
    assert.equal(mcp.requests.filter((r) => r.method === "tools/call").at(-1)!.headers["mcp-session-id"], "s2");
  });

  test("相同请求一小时内走缓存，不再访问上游", async () => {
    let clock = 1_000_000;
    const { mcp, client } = make({}, { now: () => clock });
    await client.searchArticles("盗窃");
    clock += 30 * 60_000;
    await client.searchArticles("盗窃");
    assert.equal(mcp.toolCalls, 1);
    clock += 31 * 60_000;
    await client.searchArticles("盗窃");
    assert.equal(mcp.toolCalls, 2);
  });

  test("每小时次数用完后拒绝，过了一小时恢复；缓存命中不占次数", async () => {
    let clock = 5_000_000;
    const { mcp, client } = make({}, { maxCallsPerHour: 2, now: () => clock });
    await client.searchArticles("a");
    await client.searchArticles("a");
    await client.searchArticles("b");
    await assert.rejects(client.searchArticles("c"), (error: unknown) => error instanceof PkulawUnavailable && error.reason === "budget");
    assert.equal(mcp.toolCalls, 2);
    clock += 3_600_001;
    await client.searchArticles("c");
    assert.equal(mcp.toolCalls, 3);
  });

  test("getArticle：查到返回条文，上游报错或查不到返回 null", async () => {
    const { client } = make();
    const found = await client.getArticle("刑法", "第二百六十四条");
    assert.equal(found?.article, "第二百六十四条");
    assert.equal(await client.getArticle("不存在的法", "第一条"), null);
  });

  test("verifyCitations：通过的带条文，没通过的带原因", async () => {
    const { mcp, client } = make();
    const checks = await client.verifyCitations([
      { law_title: "中华人民共和国刑法", article_number: "第二百六十四条" },
      { law_title: "中华人民共和国刑法", article_number: "第九百九十九条" },
    ]);
    assert.deepEqual(checks.map((c) => c.status), ["matched", "not_found"]);
    assert.equal(checks[0]!.article?.article, "第二百六十四条");
    assert.equal(checks[1]!.article, null);
    assert.equal(checks[1]!.note, "未找到这一条。");
    assert.deepEqual(mcp.requests.at(-1)!.args!.user_law, []);
    assert.deepEqual(await client.verifyCitations([]), []);
  });

  test("上游出错时只有固定的一句话，Token 和上游文字都不出现", async () => {
    const cases: [string, FakeMcpOptions, string][] = [
      ["网络错误", { networkError: true }, "network"],
      ["401", { status: 401 }, "auth"],
      ["500", { status: 500 }, "protocol"],
    ];
    for (const [label, options, reason] of cases) {
      const { client } = make(options);
      await assert.rejects(client.searchArticles("盗窃"), (error: unknown) => {
        assert.ok(error instanceof PkulawUnavailable, label);
        assert.equal(error.reason, reason, label);
        const text = `${error.message} ${error.stack ?? ""} ${JSON.stringify(error)}`;
        assert.ok(!text.includes(FAKE_TOKEN), label);
        assert.ok(!text.includes("denied"), label);
        assert.equal(error.message, "法条服务暂时不可用");
        return true;
      });
    }
  });

  test("配置文件不存在或没有 Token 时按未启用处理，错误里没有路径", async () => {
    const missing = createPkulawClient({ configFile: "/nonexistent/pkulaw.json", maxCallsPerHour: 5, fetchImpl: createFakeMcp().fetch });
    await assert.rejects(missing.searchArticles("x"), (error: unknown) => error instanceof PkulawUnavailable && error.reason === "disabled" && !error.message.includes("nonexistent"));
    const noToken = make({}, { configFile: writeConfig({ "pkulaw-search": { url: "https://x.example.test/mcp", headers: {} } }) });
    await assert.rejects(noToken.client.searchArticles("x"), (error: unknown) => error instanceof PkulawUnavailable && error.reason === "disabled");
  });

  test("只接受北大法宝域名的链接", async () => {
    const mcp = createFakeMcp({
      tools: { search_law_articles: () => ({ structured: { result: [{ gid: "g", law_title: "某法", article_label: "第一条", article_content: "第一条 内容", timeliness: "现行有效", effectiveness: "法律", citation: "https://evil.example.test/x" }] } }) },
    });
    const client = createPkulawClient({ configFile: writeConfig(), maxCallsPerHour: 5, fetchImpl: mcp.fetch });
    assert.equal((await client.searchArticles("x"))[0]!.url, "");
  });

  test("parseRpcBody：坏数据返回 null，SSE 取带 id 的那条", () => {
    assert.equal(parseRpcBody("application/json", "not json"), null);
    assert.equal(parseRpcBody("text/event-stream", "data: oops\n\n"), null);
    const sse = `data: {"method":"ping"}\n\ndata: {"id":3,"result":{}}\n\n`;
    assert.deepEqual(parseRpcBody("text/event-stream", sse), { id: 3, result: {} });
  });
});

describe("法条整理", () => {
  test("只留现行有效，去掉修正案和重复，法律在司法解释前，最多 6 条", () => {
    const amend = article({ law: "中华人民共和国刑法修正案(八)", article: "第三十九条" });
    const expired = article({ law: "旧法", article: "第一条", status: "废止或失效" });
    const other = article({ law: "某部门规范性文件", article: "第五条", kind: "部门规范性文件" });
    const input = [THEFT_JUDICIAL, amend, expired, THEFT_264, THEFT_264, other];
    const out = toStatutes(input);
    assert.deepEqual(out.map((s) => s.article), ["第二百六十四条", "第三条"]);
    assert.ok(out.every((s) => !("status" in s)));
    const many = Array.from({ length: 10 }, (_, i) => article({ law: `法${i}`, article: `第${i}条` }));
    assert.equal(toStatutes(many).length, MAX_STATUTES);
    assert.deepEqual(toStatutes(many).map((s) => s.law), many.slice(0, MAX_STATUTES).map((s) => s.law));
  });

  test("查询：案情相近时带首个罪名，案情只取前 300 字", () => {
    const text = "案".repeat(500);
    assert.equal(statuteQuery({ text, crime: ["盗窃罪", "诈骗罪"], close: true }), `盗窃罪 ${"案".repeat(300)}`);
    assert.equal(statuteQuery({ text: ` ${text} `, crime: ["盗窃罪"], close: false }), "案".repeat(300));
    assert.equal(statuteQuery({ text: "短", crime: [], close: true }), "短");
  });
});
