import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LegalHit } from "@lcr/shared";
import { ASK_CASES_MAX, buildAskContext, legalContextOf } from "../src/lib/ask-context.ts";
import {
  PROMPT_COMPARE_ONE,
  PROMPT_COMPARE_TOP,
  PROMPT_REPORT,
  PROMPT_SEARCH,
  QUERY_TEXT_MAX,
  prefillFor,
  quickQuestions,
} from "../src/lib/legal-prompts.ts";
import { queryProblem } from "../src/components/legal/format.ts";
import { runTransition, type TransitionEnv } from "../src/lib/view-transition.ts";

const hit = (rank: number, level: LegalHit["level"] = "low"): LegalHit => ({
  doc_id: `d${rank}`,
  rank,
  level,
  title: `案例${rank}`,
  judgement: "",
});

describe("预填问题（与重构文档第 4 节的表一致）", () => {
  test("四个入口的预填文字逐字一致，都是一句话", () => {
    assert.equal(PROMPT_SEARCH, "查找与这段案情相近的案例。");
    assert.equal(PROMPT_COMPARE_ONE, "这个案例和我的案情有哪些关键异同？哪些地方可以参考？");
    assert.equal(PROMPT_COMPARE_TOP, "对比前 3 个案例，说明它们各自在哪些事实条件下可供参考。");
    assert.equal(PROMPT_REPORT, "生成本次类案检索报告。");
  });
  test("预填和快捷问题里没有案情原文、编号、工具名，也没有法条", () => {
    const all = [PROMPT_SEARCH, PROMPT_COMPARE_ONE, PROMPT_COMPARE_TOP, PROMPT_REPORT, ...quickQuestions(true).flatMap((q) => [q.label, q.question])];
    for (const text of all) {
      assert.doesNotMatch(text, /erf_|doc_id|history_id|案情：|法条|量刑/);
      assert.ok(text.length < 40);
    }
  });
  test("快捷问题：整次检索两个，选中案例时再多一个单案对比", () => {
    assert.deepEqual(quickQuestions(false).map((q) => q.question), [PROMPT_COMPARE_TOP, PROMPT_REPORT]);
    assert.deepEqual(quickQuestions(true).map((q) => q.question), [PROMPT_COMPARE_ONE, PROMPT_COMPARE_TOP, PROMPT_REPORT]);
  });
  test("预填：有选中案例是单案对比，否则是整个结果集", () => {
    assert.equal(prefillFor(true), PROMPT_COMPARE_ONE);
    assert.equal(prefillFor(false), PROMPT_COMPARE_TOP);
  });
});

describe("案情上限", () => {
  test("超过上限时给明确提示和字数，不截断", () => {
    const message = queryProblem("案".repeat(QUERY_TEXT_MAX + 5));
    assert.match(message ?? "", new RegExp(`最多 ${QUERY_TEXT_MAX} 个字`));
    assert.match(message ?? "", new RegExp(`现在有 ${QUERY_TEXT_MAX + 5} 个字`));
    assert.match(message ?? "", /已保留/);
    assert.equal(queryProblem("案".repeat(QUERY_TEXT_MAX)), null);
  });
});

describe("buildAskContext / legalContextOf", () => {
  const hits = [1, 2, 3, 4, 5].map((rank) => hit(rank, rank === 1 ? "high" : "low"));
  const retrieval = { id: "ls_1", text: "第一段\n\n第二段，保留换行。", close: true, hits };
  test("最多 3 个案例；案情原文一字不改", () => {
    const context = buildAskContext(retrieval, null, "c1");
    assert.deepEqual(context.cases.map((item) => [item.docId, item.rank, item.title, item.level]), [
      ["d1", 1, "案例1", "high"],
      ["d2", 2, "案例2", "low"],
      ["d3", 3, "案例3", "low"],
    ]);
    assert.equal(context.cases.length, ASK_CASES_MAX);
    assert.equal(context.docId, null);
    assert.equal(context.id, "c1");
    assert.equal(context.queryText, retrieval.text);
    assert.equal(context.close, true);
  });
  test("从排在后面的案例进入时，把它放进卡片并选中；不存在的案例编号被忽略", () => {
    assert.deepEqual(buildAskContext(retrieval, "d5").cases.map((item) => item.rank), [1, 2, 5]);
    assert.equal(buildAskContext(retrieval, "d5").docId, "d5");
    assert.equal(buildAskContext(retrieval, "d2").docId, "d2");
    assert.equal(buildAskContext(retrieval, "nope").docId, null);
  });
  test("发给服务端的只有检索编号和案例编号，没有案情原文", () => {
    assert.deepEqual(legalContextOf(buildAskContext(retrieval)), { history_id: "ls_1" });
    assert.deepEqual(legalContextOf(buildAskContext(retrieval, "d2")), { history_id: "ls_1", doc_id: "d2" });
    assert.equal(JSON.stringify(legalContextOf(buildAskContext(retrieval, "d2"))).includes("第一段"), false);
  });
});

describe("runTransition", () => {
  const makeEnv = (overrides: Partial<TransitionEnv> = {}) => {
    const attrs = new Map<string, string>();
    const env: TransitionEnv = {
      root: { setAttribute: (name, value) => { attrs.set(name, value); }, removeAttribute: (name) => { attrs.delete(name); } },
      reducedMotion: false,
      flush: (update) => update(),
      ...overrides,
    };
    return { env, attrs };
  };

  test("浏览器不支持时直接更新，不留下属性", () => {
    const { env, attrs } = makeEnv();
    let updated = 0;
    runTransition(() => { updated += 1; }, "forward", env);
    assert.equal(updated, 1);
    assert.equal(attrs.size, 0);
  });
  test("用户要求减少动效时直接更新", () => {
    let started = 0;
    const { env } = makeEnv({ reducedMotion: true, start: () => { started += 1; return { finished: Promise.resolve() }; } });
    let updated = 0;
    runTransition(() => { updated += 1; }, "back", env);
    assert.equal(updated, 1);
    assert.equal(started, 0);
  });
  test("支持时在过渡里更新，方向写到根节点，结束后清掉", async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const order: string[] = [];
    const { env, attrs } = makeEnv({
      start: (update) => { order.push("start"); update(); return { finished }; },
      flush: (update) => { order.push("flush"); update(); },
    });
    runTransition(() => { order.push("update"); }, "back", env);
    assert.deepEqual(order, ["start", "flush", "update"]);
    assert.equal(attrs.get("data-vt-dir"), "back");
    finish();
    await finished;
    await Promise.resolve();
    assert.equal(attrs.has("data-vt-dir"), false);
  });
  test("过渡被打断（finished 拒绝）时也清掉属性", async () => {
    const finished = Promise.reject(new Error("skipped"));
    const { env, attrs } = makeEnv({ start: () => ({ finished }) });
    runTransition(() => {}, "forward", env);
    await finished.catch(() => {});
    await Promise.resolve();
    assert.equal(attrs.has("data-vt-dir"), false);
  });
  test("start 同步抛错时回退成直接更新", () => {
    const { env, attrs } = makeEnv({ start: () => { throw new Error("boom"); } });
    let updated = 0;
    runTransition(() => { updated += 1; }, "forward", env);
    assert.equal(updated, 1);
    assert.equal(attrs.size, 0);
  });
});
