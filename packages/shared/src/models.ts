// 模型配置的共用类型（ADR D14）：系统目录由管理员在后台维护，用户还可以添加自己的模型服务。
// 「我的模型」的实际校验在 server/src/agent/custom-providers.ts，这里只放前后端都需要的常量和类型。

export type ModelErrorCode =
  | "custom_provider_not_found"
  | "custom_provider_invalid"
  | "custom_provider_limit"
  | "custom_models_limit"
  | "unsafe_provider_url"
  | "provider_test_failed";

/** Pi 1.3.0 支持的接口协议里，开放给用户自配的四种（对应 Pi 模型配置的 API 下拉框）。 */
export const CUSTOM_API_TYPES = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
] as const;

export type CustomApiType = (typeof CUSTOM_API_TYPES)[number];

/** 界面上显示接口协议的方式，让用户明白自己填的是什么。 */
export const CUSTOM_API_LABELS: Record<CustomApiType, string> = {
  "openai-completions": "OpenAI 兼容（/chat/completions）",
  "openai-responses": "OpenAI Responses（/responses）",
  "anthropic-messages": "Anthropic 兼容（/messages）",
  "google-generative-ai": "Google Gemini（:generateContent）",
};

/** 一个用户最多能加几个自己的模型服务。 */
export const MAX_CUSTOM_PROVIDERS = 5;

/** 一个自定义服务里最多几个模型。 */
export const MAX_CUSTOM_MODELS = 20;

export const CUSTOM_PROVIDER_NAME_MAX = 60;
export const CUSTOM_BASE_URL_MAX = 500;
export const CUSTOM_MODEL_ID_MAX = 100;
export const CUSTOM_MODEL_NAME_MAX = 100;
export const CUSTOM_CONTEXT_WINDOW_MAX = 4_000_000;
export const CUSTOM_MAX_TOKENS_MAX = 1_000_000;

/** 用户填的一个模型。id 和服务方模型目录里的 id 一致（比如 gpt-4o、claude-3-5-sonnet）。 */
export interface CustomModelInput {
  id: string;
  /** 显示名，不填用 id。 */
  name?: string;
  contextWindow: number;
  maxTokens: number;
  /** 模型支持图片输入。 */
  image: boolean;
  /** 模型带思考/推理档位。 */
  reasoning: boolean;
}

/** 保存（新增或更新）一个自定义服务。key 为空表示沿用已保存的 Key。 */
export interface SaveCustomProviderRequest {
  name: string;
  api: CustomApiType;
  /** 必须以 https:// 开头。 */
  baseUrl: string;
  key?: string;
  models: CustomModelInput[];
}

/**
 * 已保存的自定义服务，给页面看：没有 Key，只有有没有、末四位和更新时间，
 * 和 KeyStore 的 my:<id> 对应。
 */
export interface CustomProviderSummary {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  key: { configured: boolean; last4?: string; updatedAt?: number };
  models: CustomModelInput[];
  updatedAt: number;
  /** 地址目前不可用（域名解析到内网等）时说明原因；此时服务不会出现在模型列表里。 */
  unavailableReason?: string;
}

export interface MyModelsResponse {
  services: CustomProviderSummary[];
}

// ---- 系统模型目录（data/system/providers.json）的共用形状 ----
// 与 server/src/agent/catalog.ts 的解析结果一致，那边是唯一解析入口。

export interface CatalogModel {
  id: string;
  name: string;
  input: ("text" | "image")[];
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  /** 选模型时显示在名称旁的一句说明，例如“日常主力”；倍率单独放在 rate。 */
  description?: string;
  /** 计费倍率，例如 0.2 显示成“0.2x”；不填就不显示。 */
  rate?: number;
  /** false 表示已下架：销售端看不到也不能选，后台保留配置方便再上架。缺省为上架。 */
  enabled?: boolean;
  compat?: Record<string, unknown>;
  /** 思考档位映射，值为 null 表示该模型不支持这一档（例如不能关掉思考）。 */
  thinkingLevelMap?: Record<string, string | null>;
}

export interface CatalogProvider {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  /** 共用同一把 Key 的提供方归为一组，用户只填一次。 */
  keyGroup: string;
  models: CatalogModel[];
}

export interface KeyGroup {
  id: string;
  name: string;
  /** 给用户看的说明，例如去哪里申请 Key。 */
  hint?: string;
}

export interface ModelCatalog {
  keyGroups: KeyGroup[];
  providers: CatalogProvider[];
  defaults: { provider: string; model: string; thinkingLevel: string };
}

/** 后台看到的模型配置：系统目录 + 有多少用户自己配了模型（不含任何 Key 和内容）。 */
export interface AdminModelsResponse {
  catalog: ModelCatalog;
  custom: { users: number; providers: number };
}

/** 后台保存系统目录。 */
export interface SaveAdminModelsRequest {
  catalog: ModelCatalog;
}