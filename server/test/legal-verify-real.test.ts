import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { defendantNames, verifyComparison, type CaseComparison, type VerifyContext } from "../src/legal/verify.ts";

// 用案例库里真实的「邓某甲、李某甲故意伤害一案」做回归：裁判结果写对人、引文能在原文定位、不串案。

const real = JSON.parse(fs.readFileSync(new URL("./fixtures/deng-li-case.json", import.meta.url), "utf8")) as { doc_id: string; ajjbqk: string; pjjg: string };
const OTHER = { facts: "被告人陈某甲酒后在路边与他人争吵，持砖头砸伤对方头部。", judgement: "被告人陈某甲犯故意伤害罪，判处有期徒刑二年。" };
const USER_TEXT = "陈建军与蔡某、王某饮酒后发生冲突，双方发生揪打，随后陈建军持刀先后刺伤蔡某和王某。";

function context(overrides: Partial<VerifyContext> = {}): VerifyContext {
  return {
    seenDocs: new Set([real.doc_id, "x2"]),
    caseTexts: async (docId) => (docId === real.doc_id ? { facts: real.ajjbqk, judgement: real.pjjg } : docId === "x2" ? OTHER : null),
    otherCases: (exclude) => (exclude === real.doc_id ? [{ docId: "x2", texts: OTHER }] : [{ docId: real.doc_id, texts: { facts: real.ajjbqk, judgement: real.pjjg } }]),
    queryText: USER_TEXT,
    ...overrides,
  };
}

const JUDGEMENT = { claim: "该案记载邓某甲犯故意伤害罪，判处有期徒刑一年九个月", case_quote: "被告人邓某甲犯故意伤害罪，判处有期徒刑一年九个月" };
const STAB = "被告人邓某甲持刀将被告人李某甲刺伤，被告人李某甲先后与陈某甲及另两名男子对被告人邓某甲实施了殴打";

function comparison(overrides: Partial<CaseComparison> = {}): CaseComparison {
  return {
    doc_id: real.doc_id,
    similarity: "中",
    judgement: JUDGEMENT,
    similar: [{ claim: "两边的材料都记载了有人持刀刺伤对方", case_quote: STAB.slice(0, 20), query_quote: "陈建军持刀先后刺伤蔡某和王某" }],
    different: [{ claim: "该案记载李某甲另与他人殴打邓某甲", case_quote: STAB }],
    reference: "可对照持刀刺伤的行为方式",
    ...overrides,
  };
}

describe("邓某甲、李某甲故意伤害一案回归", () => {
  test("原案记载的两位被告人都能识别出来", () => {
    assert.deepEqual(defendantNames({ facts: real.ajjbqk, judgement: real.pjjg }).filter((name) => ["邓某甲", "李某甲"].includes(name)).sort(), ["李某甲", "邓某甲"]);
  });

  test("裁判结果写对人、引文能在原文定位，通过", async () => {
    const result = await verifyComparison({ summary: "该案与我的案情都涉及持刀刺伤。", comparisons: [comparison()] }, context());
    assert.deepEqual(result, { ok: true, errors: [] });
  });

  test("把李某甲的刑期写到邓某甲名下退回", async () => {
    const swapped = comparison({ judgement: { claim: "该案记载邓某甲犯故意伤害罪，判处有期徒刑七个月", case_quote: "被告人李某甲犯故意伤害罪，判处有期徒刑七个月" } });
    const result = await verifyComparison({ summary: "对比", comparisons: [swapped] }, context());
    assert.match(result.errors.join("\n"), /写到「邓某甲」，但引文里没有这个人/);
  });

  test("刑期数字对不上引文退回", async () => {
    const wrong = comparison({ judgement: { claim: "该案记载邓某甲判处有期徒刑二年", case_quote: "被告人邓某甲犯故意伤害罪，判处有期徒刑一年九个月" } });
    const result = await verifyComparison({ summary: "对比", comparisons: [wrong] }, context());
    assert.match(result.errors.join("\n"), /「二年」没有出现在引文里/);
  });

  test("别的案例的话不能写成这个案", async () => {
    const crossed = comparison({ different: [{ claim: "该案记载持砖头砸伤对方", case_quote: "被告人陈某甲酒后在路边与他人争吵，持砖头砸伤对方头部" }] });
    const result = await verifyComparison({ summary: "对比", comparisons: [crossed] }, context());
    assert.match(result.errors.join("\n"), /出自案例 x2，不是 40445/);
  });

  test("没有记载的内容不能当引文：原文里没有携刀动机", async () => {
    const invented = comparison({ similar: [{ claim: "两案行为人都是为防身携刀", case_quote: "邓某甲为防身随身携带弹簧刀" }] });
    const result = await verifyComparison({ summary: "对比", comparisons: [invented] }, context());
    assert.match(result.errors.join("\n"), /逐字找不到/);
  });

  test("用户案情的引文必须是用户写过的话", async () => {
    const wrong = comparison({ similar: [{ claim: "两边的材料都记载了有人持刀刺伤对方", case_quote: STAB.slice(0, 20), query_quote: "陈建军承认自己先动手" }] });
    const result = await verifyComparison({ summary: "对比", comparisons: [wrong] }, context());
    assert.match(result.errors.join("\n"), /query_quote 在用户提交的案情里逐字找不到/);
  });
});
