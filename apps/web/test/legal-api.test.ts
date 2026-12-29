import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { ApiFailure } from "../src/api.ts";
import { LEVEL_LABEL, MISSING_TEXT, groupByAspect, isBlank, queryProblem, relativeTime } from "../src/components/legal/format.ts";
import { DEFAULT_APP_MODE, loadAppMode, saveAppMode, type ModeStorage } from "../src/lib/app-mode.ts";
import { isPrecomputedMiss, isServiceUnavailable, legalApi, legalErrorMessage, reportContentUrl } from "../src/lib/legal-api.ts";
import { QUERY_TEXT_MAX, QUERY_TEXT_MIN } from "../src/lib/legal-prompts.ts";
import { isLegalToolName, isReportToolName, legalStatusKey } from "../src/lib/tool-names.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Recorded {
  url: string;
  method: string | undefined;
  body: string | undefined;
}

function mockFetch(status: number, payload: unknown): Recorded[] {
  const calls: Recorded[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
    if (status === 204) return new Response(null, { status });
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

describe("legalErrorMessage", () => {
  test("已知错误码给出中文说明", () => {
    assert.match(legalErrorMessage(new ApiFailure(503, "legal_service_unavailable" as never)), /检索服务暂时不可用/);
    assert.equal(legalErrorMessage(new ApiFailure(404, "legal_case_not_found" as never)), "没有找到这个案例");
    assert.equal(legalErrorMessage(new ApiFailure(404, "legal_history_not_found" as never)), "没有找到这条检索记录");
    assert.equal(legalErrorMessage(new ApiFailure(0, "network_error")), "网络连接失败，请检查网络后重试");
  });
  test("未知错误码和非接口异常不带出内部信息", () => {
    assert.equal(legalErrorMessage(new ApiFailure(500, "boom" as never)), "操作失败，请稍后重试");
    assert.equal(legalErrorMessage(new Error("ECONNRESET 10.0.0.1")), "操作失败，请稍后重试");
    assert.equal(legalErrorMessage(undefined), "操作失败，请稍后重试");
  });
  test("只有服务未启动和网络错误可以重试", () => {
    assert.equal(isServiceUnavailable(new ApiFailure(503, "legal_service_unavailable" as never)), true);
    assert.equal(isServiceUnavailable(new ApiFailure(0, "network_error")), true);
    assert.equal(isServiceUnavailable(new ApiFailure(400, "legal_bad_request" as never)), false);
    assert.equal(isServiceUnavailable(new Error("x")), false);
  });
});

describe("reportContentUrl", () => {
  test("路径整体编码，中文、斜杠和特殊字符不会截断查询串", () => {
    assert.equal(reportContentUrl("类案检索报告-202611161030.html"), `/api/me/reports/content?path=${encodeURIComponent("类案检索报告-202611161030.html")}`);
    assert.equal(reportContentUrl("a/b c&d#e.html"), "/api/me/reports/content?path=a%2Fb%20c%26d%23e.html");
  });
});

describe("legalApi（mock fetch）", () => {
  test("retrieve 以 POST 发送 { text }", async () => {
    const calls = mockFetch(200, { id: "h1", text: "案情", crime: [], close: true, created_at: 1, hits: [] });
    const result = await legalApi.retrieve("张三盗窃他人手机");
    assert.equal(result.id, "h1");
    assert.deepEqual(calls, [{ url: "/api/legal/retrieve", method: "POST", body: JSON.stringify({ text: "张三盗窃他人手机" }) }]);
  });
  test("examples 和 history 是 GET，不带请求体", async () => {
    const calls = mockFetch(200, { examples: [], items: [] });
    await legalApi.examples();
    await legalApi.history();
    assert.deepEqual(calls.map((c) => [c.method, c.url, c.body]), [
      ["GET", "/api/legal/examples", undefined],
      ["GET", "/api/legal/history", undefined],
    ]);
  });
  test("id 和 docId 放进路径前先编码", async () => {
    const calls = mockFetch(200, {});
    await legalApi.historyItem("a/b?c");
    await legalApi.caseDetail("h 1", "doc/2#x");
    assert.equal(calls[0]!.url, "/api/legal/history/a%2Fb%3Fc");
    assert.equal(calls[1]!.url, "/api/legal/history/h%201/cases/doc%2F2%23x");
  });
  test("deleteHistory 用 DELETE，204 返回 undefined", async () => {
    const calls = mockFetch(204, null);
    assert.equal(await legalApi.deleteHistory("h1"), undefined);
    assert.deepEqual(calls.map((c) => [c.method, c.url]), [["DELETE", "/api/legal/history/h1"]]);
  });
  test("feedback 以 POST 发送整个请求体", async () => {
    const calls = mockFetch(200, { ok: true });
    await legalApi.feedback({ history_id: "h1", doc_id: "d1", kind: "useful" });
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.url, "/api/legal/feedback");
    assert.deepEqual(JSON.parse(calls[0]!.body!), { history_id: "h1", doc_id: "d1", kind: "useful" });
  });
  test("接口返回错误码时抛出 ApiFailure", async () => {
    mockFetch(404, { error: "legal_history_not_found" });
    await assert.rejects(legalApi.historyItem("x"), (error: unknown) => error instanceof ApiFailure && error.code === ("legal_history_not_found" as never) && error.status === 404);
  });
  test("fetch 本身失败时按网络错误处理", async () => {
    globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    await assert.rejects(legalApi.history(), (error: unknown) => error instanceof ApiFailure && error.code === "network_error");
  });
});

describe("format 换算", () => {
  test("relativeTime：刚刚、分钟、小时、天，超过一周显示日期", () => {
    const now = new Date(2026, 10, 16, 12, 0, 0).getTime();
    assert.equal(relativeTime(now - 20_000, now), "刚刚");
    assert.equal(relativeTime(now - 5 * 60_000, now), "5 分钟前");
    assert.equal(relativeTime(now - 3 * 3_600_000, now), "3 小时前");
    assert.equal(relativeTime(now - 2 * 86_400_000, now), "2 天前");
    assert.equal(relativeTime(new Date(2026, 9, 1).getTime(), now), "10月1日");
    assert.equal(relativeTime(new Date(2025, 11, 31).getTime(), now), "2025年12月31日");
    assert.equal(relativeTime(Number.NaN, now), "");
  });
  test("queryProblem：太短、太长给提示，正常返回 null", () => {
    assert.match(queryProblem("a")!, new RegExp(`至少输入 ${QUERY_TEXT_MIN} 个字`));
    assert.match(queryProblem("  ")!, /至少输入/);
    assert.match(queryProblem("案".repeat(QUERY_TEXT_MAX + 1))!, new RegExp(`最多 ${QUERY_TEXT_MAX} 个字`));
    assert.equal(queryProblem("盗窃手机"), null);
    assert.equal(queryProblem("案".repeat(QUERY_TEXT_MAX)), null);
  });
  test("等级文字齐全", () => {
    assert.deepEqual(LEVEL_LABEL, { high: "高度相关", medium: "相关", low: "可参考" });
  });
});

describe("来源与缺失字段", () => {
  test("关键句按刑事比对顺序分组，组内保持原文顺序，没有类别的放最后", () => {
    const groups = groupByAspect([
      { aspect: "量刑情节", text: "a" },
      { aspect: null, text: "b" },
      { aspect: "犯罪行为", text: "c" },
      { aspect: "量刑情节", text: "d" },
    ]);
    assert.deepEqual(groups.map((g) => [g.aspect, g.items.map((i) => i.text)]), [["犯罪行为", ["c"]], ["量刑情节", ["a", "d"]], ["其他事实", ["b"]]]);
  });
  test("空字段显示「文书未载明此部分」", () => {
    assert.equal(MISSING_TEXT, "文书未载明此部分");
    assert.equal(isBlank(""), true);
    assert.equal(isBlank("  \n "), true);
    assert.equal(isBlank(undefined), true);
    assert.equal(isBlank("判处有期徒刑"), false);
  });
  test("没有相近判例是单独的一类，不当作故障，也不能重试", () => {
    const miss = new ApiFailure(409, "legal_precomputed_miss" as never);
    assert.equal(isPrecomputedMiss(miss), true);
    assert.equal(isPrecomputedMiss(new ApiFailure(503, "legal_service_unavailable" as never)), false);
    assert.equal(isPrecomputedMiss(new Error("x")), false);
    assert.equal(legalErrorMessage(miss), "没有找到与这段案情相近的刑事判例");
    assert.equal(isServiceUnavailable(miss), false);
  });
});

describe("案例详情接口", () => {
  test("只取原文两块，路径里的编号先编码", async () => {
    const calls = mockFetch(200, { doc_id: "d1", title: "t", level: "low", judgement: "判决", facts: "案情" });
    const detail = await legalApi.caseDetail("h 1", "doc/2");
    assert.deepEqual(Object.keys(detail).sort(), ["doc_id", "facts", "judgement", "level", "title"]);
    assert.equal(calls[0]!.url, "/api/legal/history/h%201/cases/doc%2F2");
  });
  test("没有法条接口和证据接口的封装", () => {
    assert.equal("statutes" in legalApi, false);
    assert.equal("evidence" in legalApi, false);
  });
});

describe("法律工具名", () => {
  test("erf_ 开头的是法律工具，其余不是", () => {
    assert.equal(isLegalToolName("erf_search_cases"), true);
    assert.equal(isLegalToolName("bash"), false);
    assert.equal(isReportToolName("erf_make_report"), true);
    assert.equal(isReportToolName("erf_search_cases"), false);
  });
  test("运行状态：检索、证据、核验、报告各一句，反馈不提示", () => {
    assert.equal(legalStatusKey("erf_list_queries"), "search");
    assert.equal(legalStatusKey("erf_read_context"), "context");
    assert.equal(legalStatusKey("erf_read_case"), "read");
    assert.equal(legalStatusKey("erf_search_cases"), "search");
    assert.equal(legalStatusKey("erf_get_evidence"), "evidence");
    assert.equal(legalStatusKey("erf_submit_comparison"), "verify");
    assert.equal(legalStatusKey("erf_make_report"), "report");
    assert.equal(legalStatusKey("erf_record_feedback"), undefined);
  });
});

describe("app-mode", () => {
  const fake = (initial: Record<string, string> = {}): ModeStorage & { data: Record<string, string> } => {
    const data = { ...initial };
    return { data, getItem: (key) => data[key] ?? null, setItem: (key, value) => { data[key] = value; } };
  };
  test("默认类案检索；存过的模式能读回来", () => {
    assert.equal(DEFAULT_APP_MODE, "retrieve");
    assert.equal(loadAppMode(fake()), "retrieve");
    const storage = fake();
    saveAppMode("chat", storage);
    assert.equal(loadAppMode(storage), "chat");
    saveAppMode("retrieve", storage);
    assert.equal(loadAppMode(storage), "retrieve");
  });
  test("存储里是脏值时回到默认", () => {
    assert.equal(loadAppMode(fake({ "lcr:app-mode": "workbench" })), "retrieve");
  });
  test("存储不可用或抛错时不崩溃", () => {
    const broken: ModeStorage = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
    };
    assert.equal(loadAppMode(broken), "retrieve");
    assert.doesNotThrow(() => saveAppMode("chat", broken));
    assert.equal(loadAppMode(null), "retrieve");
    assert.doesNotThrow(() => saveAppMode("chat", null));
  });
});
