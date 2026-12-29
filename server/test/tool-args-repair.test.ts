import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";
import { parseToolCallArguments, type AssistantMessage } from "@earendil-works/pi-ai";
import { repairToolArguments, repairToolCalls, withToolArgumentRepair } from "../src/agent/tool-args-repair.ts";

// 用 Pi 自己的解析器生成 argumentsError，格式变化时这里会先失败。
function errorFor(raw: string): string {
  const parsed = parseToolCallArguments(raw);
  assert.ok(parsed.argumentsError, `应当解析失败：${raw}`);
  return parsed.argumentsError;
}

describe("工具参数修复", () => {
  test("完整对象后面有多余内容：取第一个对象", () => {
    assert.deepEqual(repairToolArguments(errorFor('{"path":"a.md"}{"path":"b.md"}')), { path: "a.md" });
    assert.deepEqual(repairToolArguments(errorFor('  {"id":"x"}\n好的，继续')), { id: "x" });
    assert.deepEqual(repairToolArguments(errorFor('{"text":"a}b\\"{c","n":[1,{"k":2}]}\n{"x":1}')), { text: 'a}b"{c', n: [1, { k: 2 }] });
  });

  test("其他畸形参数继续报错", () => {
    for (const raw of [
      '{"path":"a.md"',
      '[{"a":1}] x',
      'ok {"a":1}',
      '{"a":1,} {"b":2}',
      '{"a":1 "b":2}',
      '{"a":"未闭合',
      "not json",
    ]) {
      assert.equal(repairToolArguments(errorFor(raw)), undefined, raw);
    }
    assert.equal(repairToolArguments("没有原文标记"), undefined);
  });

  test("消息里只修能修的工具调用，日志只含工具名", () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const bad = errorFor('{"path":"secret.md"}{"path":"b.md"}');
      const unfixable = errorFor('{"path":"a.md"');
      const message = {
        role: "assistant",
        content: [
          { type: "text", text: "好的" },
          { type: "toolCall", id: "1", name: "read", arguments: {}, argumentsError: bad },
          { type: "toolCall", id: "2", name: "read", arguments: {}, argumentsError: unfixable },
          { type: "toolCall", id: "3", name: "find_cases", arguments: { q: "x" } },
        ],
      } as unknown as AssistantMessage;
      repairToolCalls(message);
      const [, fixed, kept, normal] = message.content as unknown as { arguments: unknown; argumentsError?: string }[];
      assert.deepEqual(fixed.arguments, { path: "secret.md" });
      assert.equal("argumentsError" in fixed, false);
      assert.equal(kept.argumentsError, unfixable);
      assert.deepEqual(normal.arguments, { q: "x" });
      assert.equal(warn.mock.callCount(), 1);
      const logged = String(warn.mock.calls[0].arguments[0]);
      assert.ok(logged.includes('"read"') && !logged.includes("secret.md"));
    } finally {
      warn.mock.restore();
    }
  });

  test("流包装：result() 返回修复后的消息，其余行为不变", async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      class FakeStream {
        #message: AssistantMessage;
        constructor(message: AssistantMessage) {
          this.#message = message;
        }
        async result() {
          return this.#message;
        }
      }
      const message = {
        role: "assistant",
        content: [{ type: "toolCall", id: "1", name: "get_opportunity", arguments: {}, argumentsError: errorFor('{"id":"o1"}{"id":"o2"}') }],
      } as unknown as AssistantMessage;
      const stream = new FakeStream(message);
      const wrapped = withToolArgumentRepair((async () => stream) as never);
      const response = (await wrapped({} as never, {} as never)) as unknown as FakeStream;
      assert.equal(response, stream);
      const final = await response.result();
      assert.equal(final, message);
      assert.deepEqual((final.content[0] as { arguments: unknown }).arguments, { id: "o1" });
    } finally {
      warn.mock.restore();
    }
  });
});
