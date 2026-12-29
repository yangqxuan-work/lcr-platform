import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  LCR_HIGHLIGHT_MAX,
  remarkLCRHighlight,
  splitLCRHighlight,
} from "../src/lib/markdown-highlight.ts";

describe("splitLCRHighlight", () => {
  test("无匹配时原样返回", () => {
    assert.deepEqual(splitLCRHighlight("普通文字 = = 没有成对"), [{ text: "普通文字 = = 没有成对", highlighted: false }]);
  });

  test("单处高亮", () => {
    assert.deepEqual(splitLCRHighlight("前面==重点内容==后面"), [
      { text: "前面", highlighted: false },
      { text: "重点内容", highlighted: true },
      { text: "后面", highlighted: false },
    ]);
  });

  test("每段最多 3 处，第 4 处起去掉 == 按普通文字显示", () => {
    const text = "==一====二====三====四==尾巴";
    const parts = splitLCRHighlight(text);
    assert.equal(parts.filter((part) => part.highlighted).length, LCR_HIGHLIGHT_MAX);
    // 第 4 处内容保留、== 被去掉。
    const plain = parts.map((part) => part.text).join("");
    assert.equal(plain, "一二三四尾巴");
    // 整段拼回字符串后不应再出现 ==（全部成对且被消费）。
    assert.equal(plain.includes("=="), false);
  });

  test("未闭合的 == 保持原样", () => {
    assert.deepEqual(splitLCRHighlight("没有闭合 ==重点"), [{ text: "没有闭合 ==重点", highlighted: false }]);
  });

  test("空内容 ==== 不处理", () => {
    assert.deepEqual(splitLCRHighlight("a ==== b"), [{ text: "a ==== b", highlighted: false }]);
  });

  test("高亮内容里不含 = 和换行", () => {
    assert.deepEqual(splitLCRHighlight("==甲=乙=="), [{ text: "==甲=乙==", highlighted: false }]);
    assert.deepEqual(splitLCRHighlight("==第一行\n第二行=="), [{ text: "==第一行\n第二行==", highlighted: false }]);
  });
});

describe("remarkLCRHighlight 插件", () => {
  interface Tree {
    type: string;
    value?: string;
    children?: Tree[] | null;
    data?: { hProperties?: { className?: string[] } };
  }

  function run(tree: Tree): void {
    remarkLCRHighlight()(tree as never);
  }

  test("text 节点拆成 text 和 strong.hl 兄弟节点", () => {
    const tree: Tree = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "看==这句话==很重要" }] }] };
    run(tree);
    const children = tree.children![0]!.children!;
    assert.deepEqual(children, [
      { type: "text", value: "看" },
      { type: "strong", data: { hProperties: { className: ["hl"] } }, children: [{ type: "text", value: "这句话" }] },
      { type: "text", value: "很重要" },
    ]);
  });

  test("行内代码（code 节点）里的 == 不受影响", () => {
    const tree: Tree = {
      type: "root",
      children: [
        { type: "paragraph", children: [
          { type: "code", value: "==这里==是代码" },
          { type: "text", value: "但==这里==会高亮" },
        ] },
      ],
    };
    run(tree);
    const children = tree.children![0]!.children!;
    assert.equal(children[0]!.type, "code");
    assert.equal((children[0] as { value?: string }).value, "==这里==是代码");
    // 第二个 text（但==这里==会高亮）拆成 text + strong.hl。
    assert.equal(children[1]!.type, "text");
    assert.equal(children[2]!.type, "strong");
  });

  test("代码块（root 下的 code 节点）不被遍历", () => {
    const tree: Tree = { type: "root", children: [{ type: "code", value: "==x==" }] };
    run(tree);
    assert.deepEqual(tree, { type: "root", children: [{ type: "code", value: "==x==" }] });
  });

  test("嵌套结构（标题、列表）都能处理", () => {
    const tree: Tree = {
      type: "root",
      children: [
        { type: "heading", children: [{ type: "text", value: "标题==重点==" }] },
        { type: "list", children: [{ type: "listItem", children: [{ type: "paragraph", children: [{ type: "text", value: "条目==一==" }] }] }] },
      ],
    };
    run(tree);
    const heading = tree.children![0]!.children!;
    assert.equal(heading[0]!.type, "text");
    assert.equal(heading[1]!.type, "strong");
    const item = tree.children![1]!.children![0]!.children![0]!.children!;
    assert.equal(item[0]!.type, "text");
    assert.equal(item[1]!.type, "strong");
  });
});