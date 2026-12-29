import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decodeFingerprint, encodeFingerprint, injectDeckWatermark } from "../src/http/watermark.ts";

const AT = new Date("2026-11-09T08:00:00.000Z");

describe("水印", () => {
  test("指纹能从夹杂普通文字的内容里还原，中文邮箱前缀也行", () => {
    const text = `前面的文字${encodeFingerprint("张三@baidu.com", AT)}后面的文字`;
    assert.equal(decodeFingerprint(text), "张三@baidu.com|2026-11-09T08:00:00.000Z");
    assert.equal(decodeFingerprint("没有指纹"), null);
  });

  test("水印插在最后一个 </body> 前，没有 </body> 就接在末尾", () => {
    const withBody = injectDeckWatermark("<html><body><p>x</p></body></html>", "a@baidu.com", AT);
    assert.ok(withBody.indexOf('id="dm-wm"') < withBody.lastIndexOf("</body>"));
    assert.ok(withBody.startsWith("<html><body><p>x</p>"));
    assert.ok(withBody.endsWith("</body></html>"));
    assert.ok(injectDeckWatermark("<p>x</p>", "a@baidu.com", AT).includes('id="dm-wm"'));
  });

  test("邮箱里的特殊字符不会破坏页面", () => {
    const html = injectDeckWatermark("<body></body>", 'a"<b>&@baidu.com', AT);
    assert.doesNotMatch(html, /a"<b>/);
  });
});
