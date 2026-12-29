import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AuthFailure } from "../auth/routes.ts";
import { checkFeedbackUpload, cleanFeedbackBody, sanitizeDisplayName, summarizeFeedback } from "./validate.ts";

describe("cleanFeedbackBody", () => {
  test("去掉首尾空白", () => {
    assert.equal(cleanFeedbackBody("  你好 \n"), "你好");
  });

  test("\\r\\n 统一成 \\n", () => {
    assert.equal(cleanFeedbackBody("第一行\r\n第二行"), "第一行\n第二行");
  });

  test("删掉控制字符，保留换行和制表符", () => {
    assert.equal(cleanFeedbackBody("a\u0000b\u0007c\td\n\u001fe"), "abc\td\ne");
  });
});

describe("sanitizeDisplayName", () => {
  test("只留最后一个路径段，去掉控制字符", () => {
    assert.equal(sanitizeDisplayName("../dir/..\\evil\u0001.pdf"), "evil.pdf");
  });

  test("去掉开头的点", () => {
    assert.equal(sanitizeDisplayName("...report.txt"), "report.txt");
  });

  test("最长 120 字", () => {
    const long = `${"a".repeat(150)}.txt`;
    const result = sanitizeDisplayName(long);
    assert.equal([...result].length, 120);
  });

  test("空名回退成「附件」", () => {
    assert.equal(sanitizeDisplayName("  /\\  "), "附件");
  });
});

describe("summarizeFeedback", () => {
  test("取第一行", () => {
    assert.equal(summarizeFeedback("第一行\n第二行"), "第一行");
  });

  test("超过 80 字截断", () => {
    const text = "字".repeat(100);
    assert.equal([...summarizeFeedback(text)].length, 80);
  });
});

describe("checkFeedbackUpload", () => {
  const part = (name: string, data = "hello") => ({ name, data: Buffer.from(data) });

  test("四种格式都接受", () => {
    for (const name of ["a.md", "b.txt", "c.pdf", "d.docx"]) {
      assert.equal(checkFeedbackUpload(part(name)).displayName, name);
    }
  });

  test("其他格式拒绝，错误码是 file_type_not_allowed", () => {
    assert.throws(() => checkFeedbackUpload(part("virus.exe")), (error: unknown) => {
      assert.ok(error instanceof AuthFailure);
      assert.equal(error.code, "file_type_not_allowed");
      return true;
    });
  });

  test("超过 20MB 拒绝，错误码是 too_many_files", () => {
    const big = Buffer.alloc(20 * 1024 * 1024 + 1);
    assert.throws(() => checkFeedbackUpload({ name: "big.txt", data: big }), (error: unknown) => {
      assert.ok(error instanceof AuthFailure);
      assert.equal(error.code, "too_many_files");
      return true;
    });
  });
});