import { ATTACHMENT_EXTENSIONS, FEEDBACK_MAX_FILE_BYTES } from "@lcr/shared";
import { AuthFailure } from "../auth/routes.ts";

// 反馈提交的纯校验：正文清洗、文件名清洗、附件检查。
// 只校验类型和大小，不做文字提取（反馈附件下载后自己看）。

/** 展示用文件名的长度上限（按字符数）。 */
export const DISPLAY_NAME_MAX_LENGTH = 120;
/** 反馈列表摘要里的正文长度上限。 */
export const SUMMARY_MAX_LENGTH = 80;

/** 去首尾空白、统一换行，再删掉其余控制字符（保留换行和制表符）。 */
export function cleanFeedbackBody(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n");
  return normalized.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
}

/** 文件名只留展示用：取最后一个路径段、去掉控制字符和开头的点，最多 120 字，空名回退成「附件」。 */
export function sanitizeDisplayName(raw: string): string {
  const base = raw.replace(/[\\/\u0000]/g, "/").split("/").pop() ?? "";
  const cleaned = base.replace(/[\u0001-\u001F\u007F]/g, "").trim().replace(/^\.+/, "").trim();
  const truncated = [...cleaned].slice(0, DISPLAY_NAME_MAX_LENGTH).join("");
  return truncated || "附件";
}

/** 给列表展示的摘要：第一行，最多 80 字。 */
export function summarizeFeedback(body: string): string {
  const firstLine = body.split("\n", 1)[0] ?? "";
  return [...firstLine].slice(0, SUMMARY_MAX_LENGTH).join("");
}

export interface UploadPart {
  name: string;
  data: Buffer;
}

/** 校验一个附件部分的类型和大小（和对话附件同一份名单），返回清洗后的展示名。 */
export function checkFeedbackUpload(part: UploadPart): { displayName: string } {
  const displayName = sanitizeDisplayName(part.name);
  const ext = extensionOf(displayName);
  if (!ext) {
    throw new AuthFailure(415, "file_type_not_allowed", undefined, { message: `「${displayName}」不是 md、txt、pdf、docx 文件` });
  }
  if (part.data.length > FEEDBACK_MAX_FILE_BYTES) {
    throw new AuthFailure(413, "too_many_files", undefined, { message: `「${displayName}」超过 20MB` });
  }
  return { displayName };
}

/** 附件的扩展名（小写、带点），不在白名单里返回空串。 */
export function extensionOf(displayName: string): string {
  const dot = displayName.lastIndexOf(".");
  const ext = dot < 0 ? "" : displayName.slice(dot).toLowerCase();
  return (ATTACHMENT_EXTENSIONS as readonly string[]).includes(ext) ? ext : "";
}