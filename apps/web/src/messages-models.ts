import type { ModelErrorCode } from "@lcr/shared";

// models 相关的错误提示，由 messages.ts 合并进总表。
export const MODELS_MESSAGES: Record<ModelErrorCode, string> = {
  custom_provider_not_found: "这个模型服务不存在或已被删除",
  custom_provider_invalid: "填写的内容不正确，请按提示修改",
  custom_provider_limit: "自己的模型服务有数量上限，请先删掉一个",
  custom_models_limit: "一个服务里的模型太多了，请删掉几个",
  unsafe_provider_url: "这个地址不能访问",
  provider_test_failed: "调用失败，请检查 Key 和地址",
};