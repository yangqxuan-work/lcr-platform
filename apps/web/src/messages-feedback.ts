import type { FeedbackErrorCode } from "@lcr/shared";

// feedback 相关的错误提示，由 messages.ts 合并进总表。
export const FEEDBACK_MESSAGES: Record<FeedbackErrorCode, string> = {
  feedback_empty: "请先填写反馈内容",
  feedback_too_long: "反馈内容太长了，请精简一下",
  feedback_not_found: "反馈不存在或已被删除",
  feedback_reply_empty: "请先填写回复内容",
  feedback_reply_too_long: "回复太长了，请精简一下",
  feedback_messages_full: "这条反馈的对话已经很长了，无法继续回复",
};