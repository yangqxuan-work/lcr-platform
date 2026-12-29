import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  LIVE_MIN_MS,
  OPEN_LABELS,
  PRECOMPUTED_LABELS,
  PRECOMPUTED_MIN_AFTER_MS,
  PRECOMPUTED_TOTAL_MS,
  REDUCED_MIN_MS,
  specFor,
  startSearchStage,
  startStage,
  type Scheduler,
  type StageView,
} from "../src/lib/stage-timeline.ts";

/** 手动推进的时钟：advance(ms) 会按时间顺序触发到期的计时器。 */
function fakeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const scheduler: Scheduler = {
    now: () => now,
    set: (fn, ms) => {
      seq += 1;
      timers.set(seq, { at: now + ms, fn });
      return seq;
    },
    clear: (handle) => { timers.delete(handle as number); },
  };
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = target;
  };
  return { scheduler, advance, pending: () => timers.size, now: () => now };
}

function runOpen(reduced = false) {
  const clock = fakeClock();
  const views: StageView[] = [];
  let doneAt: number | null = null;
  const stage = startStage(specFor("open", reduced), { onChange: (v) => views.push(v), onDone: () => { doneAt = clock.now(); } }, clock.scheduler);
  return { clock, stage, views, doneAt: () => doneAt, last: () => views[views.length - 1]! };
}

function runSearch(reduced = false) {
  const clock = fakeClock();
  const views: StageView[] = [];
  let doneAt: number | null = null;
  let doneCount = 0;
  const run = startSearchStage(
    { onChange: (v) => views.push(v), onDone: () => { doneAt = clock.now(); doneCount += 1; } },
    { reduced },
    clock.scheduler,
  );
  return { clock, run, views, doneAt: () => doneAt, doneCount: () => doneCount, last: () => views[views.length - 1]! };
}

describe("预计算结果的三步", () => {
  test("分析案情要素 → 匹配相近判例 → 标注关键事实", () => {
    assert.deepEqual([...PRECOMPUTED_LABELS], ["分析案情要素", "匹配相近判例", "标注关键事实"]);
    assert.ok(PRECOMPUTED_TOTAL_MS >= 1500 && PRECOMPUTED_TOTAL_MS <= 2500);
  });
});

describe("startSearchStage", () => {
  test("请求在途时只有一行「正在检索」：没有步骤，不会提前完成任何一步", () => {
    const r = runSearch();
    assert.deepEqual(r.last(), { labels: [], done: 0 });
    r.clock.advance(10_000);
    assert.equal(r.views.length, 1);
    assert.equal(r.doneAt(), null);
  });

  test("预计算结果瞬间返回：短暂停顿后分步展示，总长约 1.9 秒，标记为预计算", () => {
    const r = runSearch();
    r.clock.advance(40);
    r.run.resolve("precomputed");
    assert.deepEqual(r.last(), { labels: PRECOMPUTED_LABELS, done: 0, precomputed: true });
    r.clock.advance(PRECOMPUTED_TOTAL_MS - 40 - 1);
    assert.equal(r.doneAt(), null);
    assert.equal(r.last().precomputed, true);
    r.clock.advance(1);
    assert.equal(r.doneAt(), 40 + (PRECOMPUTED_TOTAL_MS - 40));
    assert.equal(r.last().done, PRECOMPUTED_LABELS.length);
    assert.equal(r.clock.pending(), 0);
  });

  test("请求本身已经很慢：分步展示缩到最短，不再叠加一整段等待", () => {
    const r = runSearch();
    r.clock.advance(5000);
    r.run.resolve("precomputed");
    r.clock.advance(PRECOMPUTED_MIN_AFTER_MS - 1);
    assert.equal(r.doneAt(), null);
    r.clock.advance(1);
    assert.equal(r.doneAt(), 5000 + PRECOMPUTED_MIN_AFTER_MS);
  });

  test("跳过：马上揭晓，只揭晓一次", () => {
    const r = runSearch();
    r.run.resolve("precomputed");
    r.clock.advance(300);
    r.run.skip();
    assert.equal(r.doneAt(), 300);
    r.clock.advance(5000);
    r.run.skip();
    assert.equal(r.doneCount(), 1);
  });

  test("响应回来之前不能跳过", () => {
    const r = runSearch();
    r.clock.advance(100);
    r.run.skip();
    assert.equal(r.doneAt(), null);
  });

  test("实时检索返回：不分步，至少停留一小会儿再揭晓，没有预计算标记", () => {
    const r = runSearch();
    r.clock.advance(50);
    r.run.resolve("live");
    assert.equal(r.last().precomputed, undefined);
    r.clock.advance(LIVE_MIN_MS - 51);
    assert.equal(r.doneAt(), null);
    r.clock.advance(1);
    assert.equal(r.doneAt(), LIVE_MIN_MS);
  });

  test("实时检索本身很慢：返回后立刻揭晓", () => {
    const r = runSearch();
    r.clock.advance(4000);
    r.run.resolve("live");
    r.clock.advance(0);
    assert.equal(r.doneAt(), 4000);
  });

  test("取消（出错、连续提交、离开页面）：之后不再变化，也不会揭晓", () => {
    const r = runSearch();
    r.run.resolve("precomputed");
    r.clock.advance(400);
    const count = r.views.length;
    r.run.cancel();
    r.run.skip();
    r.clock.advance(10_000);
    assert.equal(r.views.length, count);
    assert.equal(r.doneAt(), null);
    assert.equal(r.clock.pending(), 0);
  });

  test("取消后再 resolve 无效", () => {
    const r = runSearch();
    r.run.cancel();
    r.run.resolve("live");
    r.clock.advance(1000);
    assert.equal(r.doneAt(), null);
  });

  test("重复 resolve 只揭晓一次", () => {
    const r = runSearch();
    r.run.resolve("live");
    r.run.resolve("precomputed");
    r.clock.advance(5000);
    assert.equal(r.doneCount(), 1);
  });

  test("偏好减少动画：没有步骤，最短 250 毫秒，预计算仍有标记", () => {
    const r = runSearch(true);
    r.run.resolve("precomputed");
    assert.deepEqual(r.last(), { labels: [], done: 0, precomputed: true });
    r.clock.advance(REDUCED_MIN_MS - 1);
    assert.equal(r.doneAt(), null);
    r.clock.advance(1);
    assert.equal(r.doneAt(), REDUCED_MIN_MS);
  });
});

describe("startStage（打开历史）", () => {
  test("只有两步，最短 600 毫秒", () => {
    const r = runOpen();
    assert.deepEqual(r.last(), { labels: OPEN_LABELS, done: 0 });
    r.stage.resolve();
    r.clock.advance(200);
    assert.equal(r.last().done, 1);
    r.clock.advance(279);
    assert.equal(r.doneAt(), null);
    r.clock.advance(1);
    assert.equal(r.last().done, 2);
    r.clock.advance(120);
    assert.equal(r.doneAt(), 600);
  });

  test("响应较慢：最后一步一直在进行，响应到了再停一下完成", () => {
    const r = runOpen();
    r.clock.advance(3000);
    assert.equal(r.last().done, 1);
    r.stage.resolve();
    r.clock.advance(99);
    assert.equal(r.last().done, 1);
    r.clock.advance(1);
    assert.equal(r.last().done, 2);
    r.clock.advance(120);
    assert.equal(r.doneAt(), 3220);
  });

  test("出错取消：之后不再变化，也不会揭晓", () => {
    const r = runOpen();
    r.clock.advance(250);
    const count = r.views.length;
    r.stage.cancel();
    r.stage.resolve();
    r.clock.advance(5000);
    assert.equal(r.views.length, count);
    assert.equal(r.doneAt(), null);
    assert.equal(r.clock.pending(), 0);
  });

  test("重复调用 resolve 只揭晓一次", () => {
    const clock = fakeClock();
    let calls = 0;
    const stage = startStage(specFor("open", false), { onChange: () => {}, onDone: () => { calls += 1; } }, clock.scheduler);
    stage.resolve();
    stage.resolve();
    clock.advance(4000);
    assert.equal(calls, 1);
  });
});

describe("偏好减少动画（打开历史）", () => {
  test("没有步骤，最短 250 毫秒，响应慢则等响应", () => {
    const fast = runOpen(true);
    assert.deepEqual(fast.last(), { labels: [], done: 0 });
    fast.stage.resolve();
    fast.clock.advance(REDUCED_MIN_MS - 1);
    assert.equal(fast.doneAt(), null);
    fast.clock.advance(1);
    assert.equal(fast.doneAt(), REDUCED_MIN_MS);

    const slow = runOpen(true);
    slow.clock.advance(2000);
    assert.equal(slow.doneAt(), null);
    slow.stage.resolve();
    slow.clock.advance(1);
    assert.equal(slow.doneAt(), 2000);
  });
  test("取消后不再揭晓", () => {
    const r = runOpen(true);
    r.stage.cancel();
    r.stage.resolve();
    r.clock.advance(1000);
    assert.equal(r.doneAt(), null);
  });
});
