import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isLegalToolName, isReportToolName, isStatuteToolName, legalStatusKey } from "../src/lib/tool-names.ts";

describe("北大法宝法条工具判定", () => {
  test("三个法条工具都识别为法条工具，其他工具不算", () => {
    for (const name of ["erf_find_statutes", "erf_get_statute", "erf_verify_statutes"]) {
      assert.equal(isStatuteToolName(name), true, name);
      assert.equal(isLegalToolName(name), true, name);
      assert.equal(isReportToolName(name), false, name);
    }
    for (const name of ["erf_search_cases", "erf_get_evidence", "erf_make_report", "read", "write"]) {
      assert.equal(isStatuteToolName(name), false, name);
    }
  });

  test("法条工具在对话里有进行中的状态文案", () => {
    for (const name of ["erf_find_statutes", "erf_get_statute", "erf_verify_statutes"]) {
      assert.equal(legalStatusKey(name), "statute", name);
    }
  });
});
