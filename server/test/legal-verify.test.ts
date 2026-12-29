import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findConclusory, verifyComparison, type CaseTexts, type ComparisonSubmission, type VerifyContext } from "../src/legal/verify.ts";
import { DOCS, QUERY_TEXT } from "./fake-erf.ts";

export function textsOf(docId: string): CaseTexts | null {
  const doc = DOCS[docId];
  return doc ? { facts: doc.ajjbqk, judgement: doc.pjjg } : null;
}

function context(overrides: Partial<VerifyContext> = {}): VerifyContext {
  return {
    seenDocs: new Set(["d1", "d2"]),
    caseTexts: async (docId) => textsOf(docId),
    otherCases: (exclude) => ["d1", "d2"].filter((id) => id !== exclude).map((docId) => ({ docId, texts: textsOf(docId)! })),
    queryText: QUERY_TEXT,
    ...overrides,
  };
}

const JUDGEMENT = { claim: "该案记载判处有期徒刑一年", case_quote: "判处有期徒刑一年" };

function submission(point: Record<string, unknown>, extra: Partial<ComparisonSubmission> = {}): ComparisonSubmission {
  return {
    summary: "d1 与我的案情最相近，两案都有夜间撬窗入室的情节。",
    comparisons: [{ doc_id: "d1", similarity: "高", judgement: JUDGEMENT, similar: [point as never], different: [], reference: "可对照撬窗入室和盗窃金额" }],
    ...extra,
  };
}

const GOOD_POINT = {
  claim: "两案都是夜间撬窗入室盗窃，金额都是3000元",
  case_quote: "于2022年8月夜间撬开某住户的窗户进入室内，盗走现金3000元",
  query_quote: "盗走现金3000元",
};

describe("类案对比核验", () => {
  test("引文逐字出现、数字有依据、裁判结果有引文时通过", async () => {
    assert.deepEqual(await verifyComparison(submission(GOOD_POINT), context()), { ok: true, errors: [] });
  });

  test("引文忽略空白和全角半角差异", async () => {
    const point = { claim: "两案都有主动投案情节", case_quote: "案发后李某　主动投案并如实供述" };
    assert.equal((await verifyComparison(submission(point), context())).ok, true);
  });

  test("改写过的引文退回", async () => {
    const point = { claim: "两案都有投案情节", case_quote: "李某案发后自首并如实交代了犯罪事实" };
    const result = await verifyComparison(submission(point), context());
    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /逐字找不到/);
  });

  test("引文太短或太长退回", async () => {
    const short = await verifyComparison(submission({ claim: "有投案情节", case_quote: "主动投案" }), context());
    assert.match(short.errors.join("\n"), /6 到 160 字/);
    const long = await verifyComparison(submission({ claim: "有投案情节", case_quote: "被告人".repeat(60) }), context());
    assert.match(long.errors.join("\n"), /6 到 160 字/);
  });

  test("claim 里的数字必须出现在引文里", async () => {
    const result = await verifyComparison(submission({ ...GOOD_POINT, claim: "两案盗窃金额都是5000元" }), context());
    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /「5000」/);
  });

  test("用户案情引文必须在用户提交的案情里；没有案情时不能用", async () => {
    const wrong = await verifyComparison(submission({ ...GOOD_POINT, query_quote: "张某持刀威胁被害人交出财物" }), context());
    assert.match(wrong.errors.join("\n"), /query_quote 在用户提交的案情里逐字找不到/);
    const none = await verifyComparison(submission(GOOD_POINT), context({ queryText: null }));
    assert.match(none.errors.join("\n"), /没有可核对的用户案情/);
  });

  test("旧的证据句编号不再参与核验", async () => {
    const result = await verifyComparison(submission({ ...GOOD_POINT, sentence_index: 9 }), context());
    assert.equal(result.ok, true);
  });

  test("没检索到的案例不能引用，案例不能重复，取不到原文退回", async () => {
    const unseen = await verifyComparison({ summary: "对比", comparisons: [{ doc_id: "d9", similarity: "低", similar: [GOOD_POINT], different: [] }] }, context());
    assert.match(unseen.errors.join("\n"), /没有检索到这个案例/);
    const twice = submission(GOOD_POINT);
    twice.comparisons.push({ ...twice.comparisons[0]! });
    assert.match((await verifyComparison(twice, context())).errors.join("\n"), /案例重复/);
    const missing = await verifyComparison(submission(GOOD_POINT), context({ caseTexts: async () => null }));
    assert.match(missing.errors.join("\n"), /取不到案例原文/);
  });

  test("引文是别的案例的话：指出出处，不当成这个案例的", async () => {
    const point = { claim: "该案记载被告人谎称代办贷款", case_quote: "被告人王某谎称可以代办贷款，骗取被害人5万元" };
    const result = await verifyComparison(submission(point), context());
    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /出自案例 d2，不是 d1/);
  });

  test("裁判结果：有 pjjg 必须写并引用 pjjg；引文不在 pjjg 里退回；没有 pjjg 不能编", async () => {
    const missing = submission(GOOD_POINT);
    delete missing.comparisons[0]!.judgement;
    assert.match((await verifyComparison(missing, context())).errors.join("\n"), /judgement：缺少裁判结果/);

    const fromFacts = submission(GOOD_POINT);
    fromFacts.comparisons[0]!.judgement = { claim: "该案记载李某主动投案", case_quote: "案发后李某主动投案并如实供述" };
    assert.match((await verifyComparison(fromFacts, context())).errors.join("\n"), /judgement：case_quote 在案例 d1 的原文里逐字找不到/);

    const invented = submission(GOOD_POINT);
    invented.comparisons[0]!.judgement = { claim: "该案记载判处有期徒刑二年", case_quote: "判处有期徒刑二年" };
    const withoutJudgement = context({ caseTexts: async () => ({ facts: DOCS.d1!.ajjbqk, judgement: "" }) });
    assert.match((await verifyComparison(invented, withoutJudgement)).errors.join("\n"), /数据源没有这个案例的裁判结果/);
    delete invented.comparisons[0]!.judgement;
    assert.equal((await verifyComparison(invented, withoutJudgement)).ok, true);
  });

  test("裁判结果陈述里的刑期要出现在引文里", async () => {
    const bad = submission(GOOD_POINT);
    bad.comparisons[0]!.judgement = { claim: "该案记载判处有期徒刑二年", case_quote: "判处有期徒刑一年" };
    assert.match((await verifyComparison(bad, context())).errors.join("\n"), /「二年」没有出现在引文里/);
  });

  test("没有任何对比点、没有案例、案例过多都退回", async () => {
    const empty = await verifyComparison({ summary: "x", comparisons: [{ doc_id: "d1", similarity: "中", judgement: JUDGEMENT, similar: [], different: [], reference: "x" }] }, context());
    assert.match(empty.errors.join("\n"), /没有任何带引文/);
    assert.match((await verifyComparison({ summary: "x", comparisons: [] }, context())).errors.join("\n"), /至少要对比一个案例/);
    const many = await verifyComparison(
      { summary: "x", comparisons: Array.from({ length: 9 }, (_, i) => ({ doc_id: `d${i}`, similarity: "低" as const, similar: [], different: [] })) },
      context(),
    );
    assert.match(many.errors.join("\n"), /一次最多对比 8 个案例/);
  });

  test("摘要、结论、提示里的断言式措辞退回", async () => {
    assert.match((await verifyComparison(submission(GOOD_POINT, { summary: "本案应当判处有期徒刑一年" }), context())).errors.join("\n"), /summary：含断言式措辞/);
    const inClaim = await verifyComparison(submission({ ...GOOD_POINT, claim: "两案金额都是3000元，必然同判" }), context());
    assert.match(inClaim.errors.join("\n"), /claim 含断言式措辞「必然」/);
    const withCaveat = submission(GOOD_POINT);
    withCaveat.comparisons[0]!.caveat = "建议上诉";
    assert.match((await verifyComparison(withCaveat, context())).errors.join("\n"), /caveat：含断言式措辞/);
  });

  test("结构要求：缺少可参考之处、结论过长、事实类别不认识、追问过多都退回", async () => {
    const noRef = submission(GOOD_POINT);
    delete noRef.comparisons[0]!.reference;
    assert.match((await verifyComparison(noRef, context())).errors.join("\n"), /reference：缺少「可参考之处」/);
    assert.match((await verifyComparison(submission(GOOD_POINT, { summary: "长".repeat(301) }), context())).errors.join("\n"), /summary：结论最多 300 字/);
    const badAspect = await verifyComparison(submission({ ...GOOD_POINT, aspect: "随便" }), context());
    assert.match(badAspect.errors.join("\n"), /aspect：只能是/);
    const many = await verifyComparison(submission(GOOD_POINT, { follow_ups: ["a", "b", "c", "d", "e", "f"] }), context());
    assert.match(many.errors.join("\n"), /follow_ups：最多 5 条/);
    assert.equal((await verifyComparison(submission({ ...GOOD_POINT, aspect: "数额数量" }, { follow_ups: ["是否有前科"] }), context())).ok, true);
  });

  test("断言式措辞按全角半角统一后再查", () => {
    assert.equal(findConclusory("该案将被判刑"), "将被判");
    assert.equal(findConclusory("两案情节相近，裁判结果记载为有期徒刑一年"), null);
  });
});
