import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ErfCaseAnnotations } from "@lcr/shared";
import type { ErfClient } from "../src/legal/client.ts";
import { MAX_PARAGRAPH_CHARS, paragraphAt, splitParagraphs } from "../src/legal/paragraphs.ts";
import { ERF_EVIDENCE_TOOL_NAME, ERF_READ_CASE_TOOL_NAME, LegalSessionState, MAX_READ_CHARS, createLegalTools } from "../src/legal/tools.ts";

const real = JSON.parse(fs.readFileSync(new URL("./fixtures/deng-li-case.json", import.meta.url), "utf8")) as { doc_id: string; ajName: string; ajjbqk: string; pjjg: string };

describe("段落切分", () => {
  test("先按换行，再按句末标点攒成不超过约 300 字的段；区间和原文对得上，同样的文本每次切法相同", () => {
    const text = `第一行。\n\n  第二行有空白。\n${"这是一句比较长的话，".repeat(10)}。${"又一句。".repeat(80)}`;
    const a = splitParagraphs(text, "f");
    assert.deepEqual(a, splitParagraphs(text, "f"));
    assert.deepEqual(a.slice(0, 2).map((p) => [p.id, p.text]), [["f1", "第一行。"], ["f2", "第二行有空白。"]]);
    for (const paragraph of a) {
      assert.equal(text.slice(paragraph.start, paragraph.end), paragraph.text);
      assert.ok(paragraph.text.trim() === paragraph.text && paragraph.text.length > 0);
    }
    assert.ok(a.slice(2).every((paragraph) => paragraph.text.length <= MAX_PARAGRAPH_CHARS + 40));
    assert.deepEqual(a.map((p) => p.id), a.map((_, i) => `f${i + 1}`));
  });

  test("没有换行的整段案情也能按句切开；位置能反查到所在段落", () => {
    const paragraphs = splitParagraphs(real.ajjbqk, "f");
    assert.ok(paragraphs.length > 10);
    const at = real.ajjbqk.indexOf("持刀将被告人李某甲刺伤");
    assert.ok(paragraphAt(paragraphs, at)!.text.includes("持刀将被告人李某甲刺伤"));
    assert.equal(paragraphAt(paragraphs, -1), null);
  });
});

type Run = (params: object) => Promise<string>;

function reader(annotations: ErfCaseAnnotations | null, state = new LegalSessionState()): { run: Run; calls: string[] } {
  const calls: string[] = [];
  const erf = {
    caseDoc: async (docId: string) => {
      calls.push(`case:${docId}`);
      return { doc_id: docId, ajName: real.ajName, ajjbqk: real.ajjbqk, pjjg: real.pjjg, n_chars: real.ajjbqk.length };
    },
    annotations: async () => annotations,
  } as unknown as ErfClient;
  state.seenDocs.add(real.doc_id);
  const { tools } = createLegalTools({ erf, reportsDir: "/nonexistent", state });
  const tool = tools.find((item) => item.name === ERF_READ_CASE_TOOL_NAME) as unknown as ToolDefinition & { execute: (id: string, params: object) => Promise<{ content: { text: string }[] }> };
  const run: Run = async (params) => (await tool.execute("c1", params)).content.map((part) => part.text).join("\n");
  return { run, calls };
}

describe("erf_read_case", () => {
  test("先裁判结果后案情，段落带编号；整份案情很长时一次只读一部分并告诉从哪一段继续", async () => {
    const { run } = reader(null);
    const first = await run({ doc_id: real.doc_id });
    assert.match(first, /\[j1\] 一、被告人邓某甲犯故意伤害罪，判处有期徒刑一年九个月。/);
    assert.match(first, /【案情】共 \d+ 段/);
    assert.match(first, /\[f1\] /);
    assert.ok(first.length < MAX_READ_CHARS + 1200, `一次返回了 ${first.length} 字`);
    const next = /part=案情，from_paragraph=(\d+) 继续读/.exec(first);
    assert.ok(next, "没读完要告诉从哪继续");
    const second = await run({ doc_id: real.doc_id, part: "案情", from_paragraph: Number(next![1]) });
    assert.match(second, new RegExp(`\\[f${next![1]}\\] `));
    assert.doesNotMatch(second, /【裁判结果】/);
  });

  test("只读裁判结果、指定段落范围；只能读本次检索里的案例；案例原文只取一次", async () => {
    const { run, calls } = reader(null);
    const only = await run({ doc_id: real.doc_id, part: "裁判结果" });
    assert.match(only, /【裁判结果】/);
    assert.doesNotMatch(only, /【案情】/);
    const range = await run({ doc_id: real.doc_id, part: "案情", from_paragraph: 2, to_paragraph: 3 });
    assert.match(range, /\[f2\] /);
    assert.match(range, /\[f3\] /);
    assert.doesNotMatch(range, /\[f1\] |\[f4\] /);
    assert.equal(calls.length, 1);
    await assert.rejects(run({ doc_id: "other" }), /不在本次检索结果里/);
  });

  test("erf_get_evidence 给裁判结果和全部关键句，只留对得上原文的，按原文顺序带类别", async () => {
    const quote = "持刀将被告人李某甲刺伤";
    const at = [...real.ajjbqk].join("").indexOf(quote);
    const cp = [...real.ajjbqk.slice(0, at)].length;
    const later = "邓某甲";
    const at2 = real.ajjbqk.indexOf(later, at + quote.length);
    const cp2 = [...real.ajjbqk.slice(0, at2)].length;
    const state = new LegalSessionState();
    state.queryText = "待检案情";
    state.keySentences.set(real.doc_id, [
      { start: cp2, end: cp2 + later.length, text: later, aspect: "主体身份" },
      { start: cp, end: cp + [...quote].length, text: quote, aspect: "犯罪行为" },
      { start: cp + 1, end: cp + 5, text: "对不上的锚点", aspect: "危害后果" },
    ]);
    const erf = {
      caseDoc: async () => ({ doc_id: real.doc_id, ajName: real.ajName, ajjbqk: real.ajjbqk, pjjg: real.pjjg, n_chars: 1 }),
      evidence: async () => { throw new Error("有关键句时不该取逐句证据"); },
    } as unknown as ErfClient;
    state.seenDocs.add(real.doc_id);
    const tool = createLegalTools({ erf, reportsDir: "/nonexistent", state }).tools.find((item) => item.name === ERF_EVIDENCE_TOOL_NAME) as unknown as { execute: (id: string, p: object) => Promise<{ content: { text: string }[] }> };
    const text = (await tool.execute("c1", { doc_id: real.doc_id })).content[0]!.text;
    assert.match(text, /【裁判结果】一、被告人邓某甲犯故意伤害罪/);
    assert.match(text, /【关键句】共 2 句/);
    assert.match(text, /1\. \[相似·犯罪行为\] 持刀将被告人李某甲刺伤\n2\. \[相似·主体身份\] 邓某甲/);
    assert.doesNotMatch(text, /对不上的锚点/);
  });

  test("标注服务不可用时照常读原文", async () => {
    const erf = {
      caseDoc: async () => ({ doc_id: real.doc_id, ajjbqk: real.ajjbqk, pjjg: real.pjjg, n_chars: 1 }),
      annotations: async () => {
        throw new Error("boom");
      },
    } as unknown as ErfClient;
    const state = new LegalSessionState();
    state.seenDocs.add(real.doc_id);
    const tool = createLegalTools({ erf, reportsDir: "/nonexistent", state }).tools.find((item) => item.name === ERF_READ_CASE_TOOL_NAME) as unknown as { execute: (id: string, p: object) => Promise<{ content: { text: string }[] }> };
    const result = await tool.execute("c1", { doc_id: real.doc_id, part: "裁判结果" });
    assert.match(result.content[0]!.text, /\[j1\] /);
  });

  test("缺字段写「数据源未提供」", async () => {
    const erf = { caseDoc: async () => ({ doc_id: "z", ajjbqk: "只有案情。", pjjg: "", n_chars: 5 }), annotations: async () => null } as unknown as ErfClient;
    const state = new LegalSessionState();
    state.seenDocs.add("z");
    const tool = createLegalTools({ erf, reportsDir: "/nonexistent", state }).tools.find((item) => item.name === ERF_READ_CASE_TOOL_NAME) as unknown as { execute: (id: string, p: object) => Promise<{ content: { text: string }[] }> };
    assert.match((await tool.execute("c1", { doc_id: "z" })).content[0]!.text, /【裁判结果】数据源未提供/);
  });
});
