// 对话相关接口（ADR D5–D7、D14）的共用类型。

/** 一组共用同一把 Key 的模型提供方，销售按组填 Key。 */
export interface KeyGroupSummary {
  id: string;
  name: string;
  hint?: string;
  /** 这组 Key 能用的模型数。 */
  modelCount?: number;
  configured: boolean;
  /** Key 的末四位，只用来辨认是哪一把。 */
  last4?: string;
  updatedAt?: number;
}

export interface KeysResponse {
  groups: KeyGroupSummary[];
}

export interface SetKeyRequest {
  key: string;
}

export interface ModelOption {
  id: string;
  name: string;
  provider: string;
  input: ("text" | "image")[];
  description?: string;
  /** 计费倍率，例如 0.2 表示 0.2x。 */
  rate?: number;
}

/** 对话模型模式：auto 自动（默认 DeepSeek-V4.1-Flash-1214），或固定使用某一款模型。 */
export const MODEL_MODES = ["auto", "deepseek", "kimi"] as const;
export type ModelMode = (typeof MODEL_MODES)[number];

export function isModelMode(value: unknown): value is ModelMode {
  return typeof value === "string" && (MODEL_MODES as readonly string[]).includes(value);
}

export interface ModelsResponse {
  modelList: ModelOption[];
  /** 这个用户上次选的模式，默认 auto。 */
  modelMode: ModelMode;
  defaultModel: { provider: string; modelId: string } | null;
  defaultThinkingLevel: string;
  /** 键是 "provider/modelId"。 */
  thinkingLevels: Record<string, string[]>;
  /** 没有配置任何 Key 时为 false，前端引导去填 Key。 */
  hasAnyKey: boolean;
}

/** 报告的展示方式：md 按 Markdown 渲染，html 在沙箱 iframe 里展示（禁脚本），text 按纯文本。 */
export type ReportKind = "markdown" | "text" | "html";

/** workspace/reports 下的一份报告，path 是相对 reports 的路径。 */
export interface ReportSummary {
  path: string;
  name: string;
  size: number;
  modified: string;
  kind: ReportKind;
}

export interface ReportsResponse {
  reports: ReportSummary[];
}

export interface ReportContent extends ReportSummary {
  content: string;
}

/** 附件只收这四种（录入商机表单和对话输入框共用，服务器按同一份名单检查）。 */
export const ATTACHMENT_EXTENSIONS = [".md", ".txt", ".pdf", ".docx"] as const;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;

/** 上传接口返回的一个文件。mention 是相对工作目录的路径，拼成 @mention 交给助手读。 */
export interface UploadedFile {
  name: string;
  /** 原文件的虚拟路径，例如 /workspace/intake/方案.pdf。 */
  path: string;
  mention: string;
  size: number;
  /** pdf、docx 转成了文本，mention 指向转出来的 .txt。 */
  converted: boolean;
}

export interface UploadResponse {
  files: UploadedFile[];
}

export type AgentErrorCode =
  | "invalid_api_key"
  | "key_test_failed"
  | "key_group_not_found"
  | "model_not_found"
  | "model_delisted"
  | "no_api_key"
  | "session_not_found"
  | "prompt_rejected"
  | "agent_busy"
  | "command_not_allowed"
  | "report_not_found"
  | "report_too_large"
  // 以下只出现在文件和附件接口
  | "file_not_found"
  | "file_too_large"
  | "path_not_allowed"
  | "not_a_directory"
  | "too_many_watchers"
  | "file_type_not_allowed"
  | "too_many_files"
  | "attachment_unreadable";

// ---- 扩展 UI 协议（桥接 pi-web 0.12.2 的 lib/rpc-manager.ts）----
// 服务器把扩展的交互请求原样推给浏览器（extension_ui_request），浏览器把结果回传
// （extension_ui_response / extension_ui_input）。形状和 pi-web 一致，方便直接搬它的界面。

/** 扩展向浏览器发起的一次 UI 请求。id 由服务器生成，回复时原样带回。 */
export type ExtensionUiRequest =
  | { type: "extension_ui_request"; id: string; method: "select"; title: string; options: string[]; timeout?: number }
  | { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string; timeout?: number }
  | { type: "extension_ui_request"; id: string; method: "input"; title: string; placeholder?: string; timeout?: number }
  | { type: "extension_ui_request"; id: string; method: "editor"; title: string; prefill?: string; timeout?: number }
  | { type: "extension_ui_request"; id: string; method: "notify"; message: string; notifyType?: "info" | "warning" | "error" }
  | { type: "extension_ui_request"; id: string; method: "setStatus"; statusKey: string; statusText?: string }
  | { type: "extension_ui_request"; id: string; method: "setWidget"; widgetKey: string; widgetLines?: string[]; widgetPlacement?: "aboveEditor" | "belowEditor" }
  | { type: "extension_ui_request"; id: string; method: "setTitle"; title: string }
  | { type: "extension_ui_request"; id: string; method: "set_editor_text"; text: string }
  // 自定义 ANSI 界面：lines 是当前渲染结果；closed: true 表示界面已关闭（含超时/取消），
  // 前端看到后要清掉对应 id 的弹窗/面板。
  | { type: "extension_ui_request"; id: string; method: "custom"; lines: string[]; closed?: boolean };

export type BlockingExtensionUiRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" | "custom" }>;

/** 浏览器对一次交互请求的回复。 */
export type ExtensionUiResponse =
  | { type: "extension_ui_response"; id: string; value: string }
  | { type: "extension_ui_response"; id: string; confirmed: boolean }
  | { type: "extension_ui_response"; id: string; cancelled: true };

// ---- 成交概率评分卡（lcr_score 工具 details）----
// 只含业务话术和一个总概率，不含任何逐项特征值、权重、编号；逐项明细只写入管理员才能查的 score_runs 表。
export interface ScoreNextStep {
  kind: "lever" | "risk";
  /** 对应信号的业务名，如"验证计划"。 */
  signal: string;
  action: string;
  /** 产出物，做完留下什么。 */
  output: string;
  owner: string;
  /** 补上这个杠杆（或化解这个风险）后，成交概率约增加的百分点。 */
  gain: number;
}

export interface ScoreCardDetails {
  kind: "lcr_score";
  /** 主数字：下一关的概率（如「走到试用验证」），报价采购阶段下一关就是成单，即成交概率。10 以下保留一位小数，其余取整；签约落地、扩容续约不给，为 null。旧会话记录里它是成交概率，没有 gateLabel。 */
  probability: number | null;
  /** 上一次同一关的主数字；第一次、换了关为 null。 */
  previous: number | null;
  /** probability - previous；第一次为 null。 */
  delta: number | null;
  /** 相比上次变化的原因，业务话术（如"拿到了明确预算金额"）。 */
  reasons: string[];
  /** 已经出现的信号，业务话术。 */
  present: string[];
  /** 还缺的信号，业务话术。 */
  missing: string[];
  /** 旧版的提升路径；新版用 steps，旧会话记录里仍可能带这个字段。 */
  paths: { actions: string[]; expected: number }[];
  /** 界面小字；新版由前端按语言显示固定说明。 */
  note: string;
  /** 评分所用的平台阶段（8 个阶段名之一）。 */
  stage?: string;
  /** 主数字在这个阶段的参考范围（百分比）：信号全无到信号齐备；签约落地、扩容续约没有。旧会话记录里是成交概率的历史范围。 */
  range?: { low: number; high: number } | null;
  /** 主数字衡量的是哪一关，如「走到试用验证」；下一关是成单时为「成交概率」。有它说明是新口径。 */
  gateLabel?: string | null;
  /** 折合最终成交的概率；下一关就是成单时为 null。 */
  conversion?: number | null;
  /** 下一关的名称和概率（如"走到试用验证"约 12%），新口径下与主数字相同。有它时，steps 的 gain 按它计。 */
  nextGate?: { label: string; probability: number; previous: number | null; range: { low: number; high: number } } | null;
  /** 没有出现任何信号，数字落在范围中部。 */
  insufficient?: boolean;
  /** 已出现的风险，业务话术。 */
  risks?: string[];
  /** 下一步指示：动作、产出物、谁来做，以及补上后增加多少点。 */
  steps?: ScoreNextStep[];
}

// ---- 案例地图（GET /api/cases/map）----
// 只返回标签摘要，不返回案例全文和审核状态（审核状态只给开发者看）；「产品」只代表方案提到，不代表已成交。

export interface CaseMapEntry {
  /** 案例卡文件名，如 "OST传媒（潮我看） × LCR….md"，界面按 /cases/<file> 打开。 */
  file: string;
  customer: string;
  /** 方案名：案例卡文件名里「×」之后的部分，不含客户名和扩展名。 */
  plan: string;
  /** 标题里"（案例客户：…）"之前的一句话结论。 */
  summary: string;
  industry: string;
  clientType: string;
  mode: string;
  stage: string;
  blockers: string[];
  products: string[];
  /** 案例演示稿：id 用于 /api/cases/decks/<id> 和 /api/cases/covers/<id>；还没做演示稿的案例没有这一项。 */
  deck?: CaseDeckInfo;
}

export interface CaseDeckInfo {
  id: string;
  /** 演示稿页数（不含点开才看到的子页）。 */
  slides: number;
  /** 有没有封面图；没有时界面显示占位。 */
  cover: boolean;
  /** 跟着源稿变的版本号，页面拼进演示稿和封面地址，重新同步后不读缓存里的旧稿。 */
  version: string;
}

/** 后台「客户案例」页的一行：案例加上浏览统计。 */
export interface AdminCaseViewItem {
  file: string;
  customer: string;
  plan: string;
  industry: string;
  hasDeck: boolean;
  views: number;
  viewers: number;
  lastViewedAt: number | null;
}

export interface AdminCaseViewsResponse {
  items: AdminCaseViewItem[];
}

export interface CaseMapResponse {
  /** 受控词表顺序，界面按这个顺序分栏。 */
  stages: string[];
  industries: string[];
  modes: string[];
  blockers: string[];
  cases: CaseMapEntry[];
}

// ---- find_cases 命中依据（工具 details 的卡片展示）----
// 字段与 server/src/agent/case-search.ts 的 FindCasesDetails 一致，前端据此渲染命中/未命中。
export interface FindCasesCardDetails {
  query: Record<string, unknown>;
  total: number;
  results: { customer: string; file: string; score: number; hits: string[]; misses: string[]; products: string[] }[];
}
