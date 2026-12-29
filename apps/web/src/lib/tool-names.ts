/**
 * Tool-name predicates shared by the chat views.
 *
 * Pi's built-in names are plain `write` / `edit`, but MCP servers expose the
 * same operations under prefixed or namespaced names, so each predicate also
 * accepts the common decorated forms.
 */

export function isWriteToolName(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return name === "write" ||
    name.startsWith("write_") ||
    name.endsWith(".write") ||
    name.endsWith("_write");
}

export function isEditToolName(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return name === "edit" ||
    name.startsWith("edit_") ||
    name.endsWith(".edit") ||
    name.endsWith("_edit") ||
    name.includes("str_replace") ||
    name.includes("replace_editor");
}

export type LegalStatusKey = "context" | "search" | "read" | "evidence" | "verify" | "report" | "statute";

const LEGAL_STATUS_KEYS: Record<string, LegalStatusKey | undefined> = {
  erf_list_queries: "search",
  erf_read_context: "context",
  erf_search_cases: "search",
  erf_read_case: "read",
  erf_get_evidence: "evidence",
  erf_submit_comparison: "verify",
  erf_make_report: "report",
  erf_find_statutes: "statute",
  erf_get_statute: "statute",
  erf_verify_statutes: "statute",
};

export function isLegalToolName(toolName: string): boolean {
  return toolName.startsWith("erf_");
}

export function isReportToolName(toolName: string): boolean {
  return toolName === "erf_make_report";
}

/** 北大法宝法条工具：结果里带法条卡片数据。 */
export function isStatuteToolName(toolName: string): boolean {
  return toolName === "erf_find_statutes" || toolName === "erf_get_statute" || toolName === "erf_verify_statutes";
}

// 返回 undefined 表示这个工具运行时也不需要提示（比如记录反馈）
export function legalStatusKey(toolName: string): LegalStatusKey | undefined {
  return LEGAL_STATUS_KEYS[toolName];
}

