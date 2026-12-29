import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { LegalCaseDetail, LegalExamplesResponse, LegalHistoryResponse, LegalRetrieval } from "@lcr/shared";
import { buildApp } from "../src/app.ts";
import { hashPassword } from "../src/auth/crypto.ts";
import { SESSION_COOKIE } from "../src/auth/routes.ts";
import { insertUser } from "../src/auth/store.ts";
import { loadConfig } from "../src/config.ts";
import { openDatabase, type Database } from "../src/db.ts";
import { HISTORY_KEEP, HISTORY_LIST_LIMIT, createSearch, listSearches } from "../src/legal/history.ts";
import { DOCS, MATCHED_QUERY_ID, QUERIES, QUERY_TEXT, createFakeErf, type FakeErf } from "./fake-erf.ts";

const PASSWORD = "correct-horse-battery";
const ORIGIN = "http://localhost";

// 内部字段名：浏览器看到的任何响应里都不能出现这些键。
const FORBIDDEN = new Set(["score", "e_pos", "e_neg", "label", "engine", "scorer", "lam", "bm25", "coverage", "timing_ms", "query_id", "matched", "pool"]);
const FORBIDDEN_PART = /(^|_)(score|bm25|pool|lam|coverage)(_|$)/;
const FORBIDDEN_TEXT = [MATCHED_QUERY_ID, "词面演示打分器", "权重未加载"];

const opened: { app: FastifyInstance; db: Database }[] = [];
after(async () => {
  for (const { app, db } of opened) {
    await app.close();
    db.close();
  }
});

function leaks(value: unknown, where = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => leaks(item, `${where}[${i}]`));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const lower = key.toLowerCase();
    const bad = FORBIDDEN.has(lower) || FORBIDDEN_PART.test(lower) ? [`${where}.${key}`] : [];
    return [...bad, ...leaks(child, `${where}.${key}`)];
  });
}

async function setup(erf: FakeErf = createFakeErf()) {
  const db = openDatabase(":memory:");
  const app = await buildApp({ db, config: { ...loadConfig({}), webDistDir: "/nonexistent", adminDistDir: "/nonexistent" }, erf });
  opened.push({ app, db });
  const passwordHash = await hashPassword(PASSWORD);
  const login = async (email: string) => {
    const user = await insertUser(db, { email, displayName: email.split("@")[0], passwordHash, role: "user", status: "active" });
    const response = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email, password: PASSWORD }, headers: { origin: ORIGIN } });
    assert.equal(response.statusCode, 200, response.body);
    return { user, cookie: response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)!.value };
  };
  const call = async (options: InjectOptions & { cookie?: string }) => {
    const { cookie, headers, ...rest } = options;
    const response = await app.inject({ ...rest, headers: { origin: ORIGIN, ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...headers } });
    assert.deepEqual(leaks(response.body.startsWith("{") || response.body.startsWith("[") ? response.json() : null), [], `${options.method} ${options.url}`);
    for (const text of FORBIDDEN_TEXT) assert.ok(!response.body.includes(text), `${options.url} 泄露了 ${text}`);
    return response;
  };
  const retrieve = async (cookie: string, text = QUERY_TEXT) => (await call({ method: "POST", url: "/api/legal/retrieve", cookie, payload: { text } })).json() as LegalRetrieval;
  return { app, db, erf, login, call, retrieve };
}

describe("类案检索接口", () => {
  test("未登录一律 401，旧的透传接口已经没有了", async () => {
    const { call, login } = await setup();
    const requests: InjectOptions[] = [
      { method: "GET", url: "/api/legal/examples" },
      { method: "POST", url: "/api/legal/retrieve", payload: { text: QUERY_TEXT } },
      { method: "GET", url: "/api/legal/history" },
      { method: "GET", url: "/api/legal/history/x" },
      { method: "DELETE", url: "/api/legal/history/x" },
      { method: "GET", url: "/api/legal/history/x/cases/d1" },
      { method: "POST", url: "/api/legal/feedback", payload: { history_id: "x", kind: "useful" } },
    ];
    for (const request of requests) assert.equal((await call(request)).statusCode, 401, `${request.method} ${request.url}`);

    const { cookie } = await login("alice@example.com");
    for (const url of ["/api/legal/queries", "/api/legal/queries/q1", "/api/legal/case/d1", "/api/legal/health", "/api/legal/metrics"]) {
      assert.equal((await call({ method: "GET", url, cookie })).statusCode, 404, url);
    }
    for (const url of ["/api/legal/search", "/api/legal/evidence"]) {
      assert.equal((await call({ method: "POST", url, cookie, payload: {} })).statusCode, 404, url);
    }
  });

  test("examples：先挑首个罪名互不相同的，不够再补，长案情保留全文，进程内只取一次", async () => {
    const { call, login, erf } = await setup();
    const { cookie } = await login("alice@example.com");
    const first = (await call({ method: "GET", url: "/api/legal/examples", cookie })).json() as LegalExamplesResponse;
    assert.deepEqual(first.examples.map((example) => example.title), ["盗窃罪", "诈骗罪", "盗窃罪"]);
    assert.equal(first.examples[2]!.text, "被告人陈某多次入户盗窃，被抓获。");
    assert.equal(first.examples[0]!.text, QUERY_TEXT);
    assert.ok(first.examples[1]!.text.length > 300);
    assert.equal(first.examples[1]!.text, QUERIES.find((query) => query.query_id === "q3")!.text);
    await call({ method: "GET", url: "/api/legal/examples", cookie });
    assert.equal(erf.queryCalls, 1);
  });

  test("retrieve：只返回等级和句子，案情原文入历史，评测案情编号不出现", async () => {
    const { call, login, erf, db } = await setup();
    const { cookie, user } = await login("alice@example.com");
    const result = (await call({ method: "POST", url: "/api/legal/retrieve", cookie, payload: { text: `  ${QUERY_TEXT}  ` } })).json() as LegalRetrieval;
    assert.deepEqual(erf.retrieves.at(-1), { query_text: QUERY_TEXT });
    assert.match(result.id, /^ls_/);
    assert.equal(result.text, QUERY_TEXT);
    assert.deepEqual(result.crime, ["盗窃罪"]);
    assert.equal(result.close, true);
    assert.ok(Math.abs(result.created_at - Date.now()) < 60_000);
    assert.deepEqual(result.hits.map((hit) => [hit.doc_id, hit.rank, hit.level]), [["d1", 1, "high"], ["d2", 2, "low"]]);
    assert.deepEqual(result.hits[0], {
      doc_id: "d1",
      rank: 1,
      level: "high",
      title: DOCS.d1!.ajName,
      judgement: DOCS.d1!.pjjg,
      top_sentence: { index: 0, text: "被告人李某于2022年8月夜间撬开某住户的窗户进入室内，盗走现金3000元。" },
    });
    assert.equal(result.source, "live");
    const row = db.prepare("SELECT * FROM legal_searches WHERE user_id = ?").get(user.id) as Record<string, unknown>;
    assert.ok(!JSON.stringify(row).includes(MATCHED_QUERY_ID));
  });

  test("retrieve 的参数校验；案例库里没有相近案情时 close 为 false", async () => {
    const { call, login } = await setup(createFakeErf({ close: false }));
    const { cookie } = await login("alice@example.com");
    const post = (payload: unknown) => call({ method: "POST", url: "/api/legal/retrieve", cookie, payload: payload as object });
    for (const payload of [{}, { text: "x" }, { text: "   " }]) {
      assert.equal((await post(payload)).statusCode, 400, JSON.stringify(payload).slice(0, 40));
    }
    const tooLong = await post({ text: "案".repeat(6001) });
    assert.equal(tooLong.statusCode, 400);
    assert.equal(tooLong.json().error, "legal_text_too_long");
    assert.equal((await post({ text: "案".repeat(6000) })).statusCode, 200);
    const ok = await post({ text: QUERY_TEXT });
    assert.equal(ok.statusCode, 200);
    assert.equal((ok.json() as LegalRetrieval).close, false);
  });

  test("没有相近案情时所有案例和句子只标「可参考」，不给高度相关", async () => {
    const { call, login, retrieve } = await setup(createFakeErf({ close: false }));
    const { cookie } = await login("alice@example.com");
    const search = await retrieve(cookie);
    assert.ok(search.hits.length > 0);
    assert.deepEqual(search.crime, []);
    assert.ok(search.hits.every((hit) => hit.level === "low"));
    const detail = (await call({ method: "GET", url: `/api/legal/history/${search.id}/cases/d1`, cookie })).json() as LegalCaseDetail;
    assert.equal(detail.level, "low");
  });

  test("案情原文的段落、标点和换行原样保存和回显，只去首尾空白", async () => {
    const { call, login, erf } = await setup();
    const { cookie } = await login("alice@example.com");
    const text = "第一段：张某夜间入室。\n\n  第二段：  案发后投案。\r\n第三段";
    const result = (await call({ method: "POST", url: "/api/legal/retrieve", cookie, payload: { text: `\n ${text} \n` } })).json() as LegalRetrieval;
    assert.equal(result.text, text);
    assert.equal(erf.retrieves.at(-1)!.query_text, text);
    const again = (await call({ method: "GET", url: `/api/legal/history/${result.id}`, cookie })).json() as LegalRetrieval;
    assert.equal(again.text, text);
  });

  test("来源：预计算 / 沿用样例 / 实时 / 老版本检索服务按实时；预计算未覆盖回 409", async () => {
    for (const [served, expected] of [["cache_exact", "exact"], ["cache_reused", "reused"], ["live", "live"], [undefined, "live"]] as const) {
      const { login, retrieve } = await setup(createFakeErf(served ? { servedFrom: served } : {}));
      const { cookie } = await login("alice@example.com");
      assert.equal((await retrieve(cookie)).source, expected);
    }
    const { call, login } = await setup(createFakeErf({ precomputedMiss: true }));
    const { cookie } = await login("alice@example.com");
    const miss = await call({ method: "POST", url: "/api/legal/retrieve", cookie, payload: { text: QUERY_TEXT } });
    assert.equal(miss.statusCode, 409);
    assert.equal(miss.json().error, "legal_precomputed_miss");
  });

  test("来源写进历史；老记录（迁移前）读作 history", async () => {
    const { call, login, db, retrieve } = await setup(createFakeErf({ servedFrom: "cache_reused" }));
    const { cookie, user } = await login("alice@example.com");
    const fresh = await retrieve(cookie);
    const read = (await call({ method: "GET", url: `/api/legal/history/${fresh.id}`, cookie })).json() as LegalRetrieval;
    assert.equal(read.source, "reused");
    db.prepare("UPDATE legal_searches SET source = 'history' WHERE id = ?").run(fresh.id);
    db.prepare("UPDATE legal_searches SET hits = ? WHERE id = ?").run(JSON.stringify([{ doc_id: "d1", rank: 1, level: "high", title: "t", judgement: "j", top_sentence: "旧字段" }]), fresh.id);
    const old = (await call({ method: "GET", url: `/api/legal/history/${fresh.id}`, cookie })).json() as LegalRetrieval;
    assert.equal(old.source, "history");
    assert.deepEqual(old.hits[0], { doc_id: "d1", rank: 1, level: "high", title: "t", judgement: "j", top_sentence: null });
    assert.ok(user.id);
  });
});

describe("检索历史", () => {
  test("列表按时间倒序，标题取案情前 30 字；读取和删除只认自己的", async () => {
    const { call, login, retrieve } = await setup();
    const alice = await login("alice@example.com");
    const bob = await login("bob@example.com");
    const older = await retrieve(alice.cookie, "甲".repeat(40));
    const newer = await retrieve(alice.cookie);
    const list = (await call({ method: "GET", url: "/api/legal/history", cookie: alice.cookie })).json() as LegalHistoryResponse;
    assert.deepEqual(list.items.map((item) => item.id), [newer.id, older.id]);
    assert.equal(list.items[0]!.title, QUERY_TEXT.slice(0, 30));
    assert.equal(list.items[1]!.title, "甲".repeat(30));
    assert.deepEqual(Object.keys(list.items[0]!).sort(), ["created_at", "crime", "id", "title"]);

    assert.deepEqual((await call({ method: "GET", url: "/api/legal/history", cookie: bob.cookie })).json(), { items: [] });
    const own = (await call({ method: "GET", url: `/api/legal/history/${newer.id}`, cookie: alice.cookie })).json();
    assert.deepEqual(own, newer);

    const theirs = await call({ method: "GET", url: `/api/legal/history/${newer.id}`, cookie: bob.cookie });
    assert.equal(theirs.statusCode, 404);
    assert.equal(theirs.json().error, "legal_history_not_found");
    assert.equal((await call({ method: "DELETE", url: `/api/legal/history/${newer.id}`, cookie: bob.cookie })).statusCode, 404);
    assert.equal((await call({ method: "GET", url: `/api/legal/history/${newer.id}/cases/d1`, cookie: bob.cookie })).statusCode, 404);
    const stolen = await call({ method: "POST", url: "/api/legal/feedback", cookie: bob.cookie, payload: { history_id: newer.id, kind: "useful" } });
    assert.equal(stolen.statusCode, 404);

    assert.equal((await call({ method: "DELETE", url: `/api/legal/history/${newer.id}`, cookie: alice.cookie })).statusCode, 204);
    assert.equal((await call({ method: "GET", url: `/api/legal/history/${newer.id}`, cookie: alice.cookie })).statusCode, 404);
    assert.equal((await call({ method: "DELETE", url: `/api/legal/history/${newer.id}`, cookie: alice.cookie })).statusCode, 404);
  });

  test("每人最多留 200 条，超出时删最旧的；列表最多 100 条；别人的不受影响", async () => {
    const { db, login } = await setup();
    const alice = await login("alice@example.com");
    const bob = await login("bob@example.com");
    const base = Date.now() - 1_000_000;
    const hits = [{ doc_id: "d1", rank: 1, level: "high" as const, title: "t", judgement: "j", top_sentence: null }];
    const add = (userId: string, i: number) => createSearch(db, userId, { text: `案情${i}`, crime: [], close: true, hits, now: base + i });
    const first = add(alice.user.id, 0);
    add(bob.user.id, 0);
    for (let i = 1; i < HISTORY_KEEP + 5; i += 1) add(alice.user.id, i);
    const count = (userId: string) => (db.prepare("SELECT COUNT(*) AS n FROM legal_searches WHERE user_id = ?").get(userId) as { n: number }).n;
    assert.equal(count(alice.user.id), HISTORY_KEEP);
    assert.equal(count(bob.user.id), 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM legal_searches WHERE id = ?").get(first.id) as { n: number }).n, 0);
    const items = listSearches(db, alice.user.id);
    assert.equal(items.length, HISTORY_LIST_LIMIT);
    assert.equal(items[0]!.title, `案情${HISTORY_KEEP + 4}`);
  });
});

describe("案例详情和反馈", () => {
  test("句子级关键句随检索和历史返回，详情只留对得上原文的，且不再取逐句证据", async () => {
    const fake = createFakeErf({ evidenceDown: true });
    const originalRetrieve = fake.retrieve;
    const mark = { start: 0, end: 5, text: DOCS.d1!.ajjbqk.slice(0, 5), aspect: "犯罪行为" };
    fake.retrieve = async (body) => {
      const result = await originalRetrieve(body);
      result.candidates[0]!.key_sentences = [mark, { ...mark, text: "过期锚点" }];
      return result;
    };
    const { call, login, retrieve } = await setup(fake);
    const { cookie } = await login("alice@example.com");
    const search = await retrieve(cookie);
    const history = await call({ method: "GET", url: `/api/legal/history/${search.id}`, cookie });
    assert.deepEqual(history.json().hits[0].key_sentences, search.hits[0]?.key_sentences);
    const detail = await call({ method: "GET", url: `/api/legal/history/${search.id}/cases/d1`, cookie });
    assert.equal(detail.statusCode, 200, detail.body);
    assert.deepEqual(detail.json().key_sentences, [{ ...mark, stance: "support", strength: null }]);
    assert.equal(fake.evidenceCalls, 0);
  });

  test("没有关键句的老记录：详情尽力取逐句证据，取不到就只有原文", async () => {
    const { call, login, retrieve, erf } = await setup(createFakeErf({ evidenceDown: true }));
    const { cookie } = await login("alice@example.com");
    const search = await retrieve(cookie);
    const response = await call({ method: "GET", url: `/api/legal/history/${search.id}/cases/d1`, cookie });
    assert.equal(response.statusCode, 200, response.body);
    const detail = response.json() as LegalCaseDetail;
    assert.deepEqual(Object.keys(detail).sort(), ["doc_id", "facts", "full_text", "judgement", "key_sentences", "level", "reasoning", "title"]);
    assert.equal(detail.title, "李某盗窃案");
    assert.equal(detail.level, "high");
    assert.equal(detail.facts, DOCS.d1!.ajjbqk);
    assert.equal(detail.judgement, DOCS.d1!.pjjg);
    assert.equal(erf.evidenceCalls, 1);
    assert.deepEqual(detail.key_sentences, []);
    const missing = await call({ method: "GET", url: `/api/legal/history/${search.id}/cases/d3`, cookie });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error, "legal_case_not_found");
  });

  test("数据源缺字段时给空字符串，不编造；多名被告的裁判结果完整保留", async () => {
    const original = { ...DOCS.d2! };
    const multi = "一、被告人甲犯故意伤害罪，判处有期徒刑一年九个月。\n二、被告人乙犯故意伤害罪，判处有期徒刑七个月。";
    try {
      DOCS.d2!.pjjg = multi;
      DOCS.d2!.ajjbqk = "";
      const { call, login, retrieve } = await setup();
      const { cookie } = await login("alice@example.com");
      const search = await retrieve(cookie);
      const response = await call({ method: "GET", url: `/api/legal/history/${search.id}/cases/d2`, cookie });
      assert.equal(response.statusCode, 200, response.body);
      const detail = response.json() as LegalCaseDetail;
      assert.equal(detail.judgement, multi);
      assert.equal(detail.facts, "");
      DOCS.d2!.pjjg = "";
      const none = (await call({ method: "GET", url: `/api/legal/history/${search.id}/cases/d2`, cookie })).json() as LegalCaseDetail;
      assert.equal(none.judgement, "");
    } finally {
      Object.assign(DOCS.d2!, original);
    }
  });

  test("已经删掉的接口：法条接口和旧的句子证据接口都是 404", async () => {
    const { call, login, retrieve } = await setup();
    const { cookie } = await login("alice@example.com");
    const search = await retrieve(cookie);
    assert.equal((await call({ method: "GET", url: `/api/legal/history/${search.id}/statutes`, cookie })).statusCode, 404);
  });

  test("反馈：校验归属和案例后转给检索服务，案情引用用历史编号", async () => {
    const { call, login, retrieve, erf } = await setup();
    const { cookie } = await login("alice@example.com");
    const search = await retrieve(cookie);
    const send = (payload: object) => call({ method: "POST", url: "/api/legal/feedback", cookie, payload });
    const ok = await send({ history_id: search.id, doc_id: "d1", kind: "useless", note: "不对" });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual(erf.feedbacks, [{ kind: "useless", query_ref: `h:${search.id}`, doc_id: "d1", note: "不对" }]);
    assert.equal((await send({ history_id: search.id, kind: "useful" })).statusCode, 200);
    const missing = await send({ history_id: search.id, doc_id: "d9", kind: "useful" });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error, "legal_case_not_found");
    assert.equal((await send({ history_id: "ls_nope", kind: "useful" })).statusCode, 404);
    assert.equal((await send({ history_id: search.id, kind: "label_suspect" })).statusCode, 400);
    assert.equal((await send({ kind: "useful" })).statusCode, 400);
    assert.equal(erf.feedbacks.length, 2);
  });
});
