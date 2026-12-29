import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS } from "./agent.ts";

// 用户反馈（设置里的「反馈」页）和后台查看接口的共用类型。

export type FeedbackStatus = "new" | "handled";

/** 正文长度上限：1..4000 字。 */
export const FEEDBACK_BODY_MAX_LENGTH = 4000;
/** 回复长度上限：1..2000 字（trim 后）。 */
export const FEEDBACK_REPLY_MAX_LENGTH = 2000;
/** 一条反馈的对话（回复）消息条数上限，不含首条正文。 */
export const FEEDBACK_MAX_MESSAGES = 100;
/** 附件个数上限：和对话附件一样。 */
export const FEEDBACK_MAX_FILES = MAX_ATTACHMENTS;
/** 单个附件大小上限：和对话附件一样。 */
export const FEEDBACK_MAX_FILE_BYTES = MAX_ATTACHMENT_BYTES;

/** 反馈对话里的一条消息；用户端返回时不带作者姓名。 */
export interface FeedbackMessage {
  id: string;
  /** admin=管理员，user=提交人。 */
  authorKind: "admin" | "user";
  body: string;
  createdAt: number;
}

/** 管理端看到的对话消息：多一个作者姓名。 */
export interface AdminFeedbackMessage extends FeedbackMessage {
  authorName: string;
}

/** 我提交的一条反馈：只有摘要和附件统计，接口不返回正文。 */
export interface UserFeedbackItem {
  id: string;
  createdAt: number;
  /** 正文第一行，最多 80 字。 */
  summary: string;
  status: FeedbackStatus;
  attachmentCount: number;
  /** 对话消息数（不含首条正文）。 */
  messageCount: number;
  /** 有没有管理员回复还没看。 */
  unread: boolean;
}

export interface UserFeedbackListResponse {
  items: UserFeedbackItem[];
  /** 全部未读反馈数（不随分页变化），设置面板红点用。 */
  unreadCount: number;
}

/** 用户端一条反馈的完整详情：正文 + 对话。 */
export interface UserFeedbackDetailItem extends UserFeedbackItem {
  body: string;
  messages: FeedbackMessage[];
}

export interface UserFeedbackDetailResponse {
  item: UserFeedbackDetailItem;
}

/** 提交成功后返回的完整条目（含正文），供前端确认。 */
export interface CreatedFeedbackItem extends UserFeedbackItem {
  body: string;
}

export interface SubmitFeedbackResponse {
  item: CreatedFeedbackItem;
}

/** 附件元数据；磁盘上的随机文件名不上传，下载按 id 走接口。 */
export interface FeedbackFileInfo {
  id: string;
  /** 展示用的文件名（已清洗，不含路径）。 */
  displayName: string;
  size: number;
  mime: string;
}

export interface AdminFeedbackItem {
  id: string;
  createdAt: number;
  status: FeedbackStatus;
  handledAt: number | null;
  handledBy: { id: string; displayName: string } | null;
  user: { id: string; displayName: string; email: string };
  body: string;
  attachments: FeedbackFileInfo[];
  /** 对话消息（含回复人姓名），按时间正序。 */
  messages: AdminFeedbackMessage[];
}

export interface AdminFeedbackListResponse {
  items: AdminFeedbackItem[];
  /** 还有更早的记录时，返回这一页最后一条的 id 当游标。 */
  nextCursor: string | null;
}

export interface AdminFeedbackResponse {
  item: AdminFeedbackItem;
}

/** PATCH /api/admin/feedback/:id 的请求体。 */
export interface UpdateFeedbackRequest {
  status: FeedbackStatus;
}

/** POST /api/me/feedback/:id/messages 和 /api/admin/feedback/:id/messages 的请求体。 */
export interface ReplyFeedbackRequest {
  body: string;
}

export type FeedbackErrorCode =
  | "feedback_empty"
  | "feedback_too_long"
  | "feedback_not_found"
  | "feedback_reply_empty"
  | "feedback_reply_too_long"
  | "feedback_messages_full";