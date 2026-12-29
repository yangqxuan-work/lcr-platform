import type { SubmitFeedbackResponse, UserFeedbackDetailResponse, UserFeedbackListResponse } from "@lcr/shared";
import { ApiFailure, call, type ClientErrorCode } from "../api.ts";

// 设置里的「反馈」：提交（+附件，multipart）和查看自己提交过的。

async function errorFailure(response: Response): Promise<never> {
  const data: unknown = await response.json().catch(() => null);
  const { error, retryAfter, message } = (data && typeof data === "object" ? data : {}) as { error?: unknown; retryAfter?: unknown; message?: unknown };
  const code = typeof error === "string" ? (error as ClientErrorCode) : "network_error";
  const seconds = Number(retryAfter ?? response.headers.get("retry-after"));
  throw new ApiFailure(
    response.status,
    code,
    Number.isFinite(seconds) && seconds > 0 ? seconds : undefined,
    typeof message === "string" ? message : undefined,
  );
}

export const feedbackApi = {
  myList: () => call<UserFeedbackListResponse>("GET", "/api/me/feedback"),
  /** 打开一条反馈的对话详情（服务端会标记已读）。 */
  myDetail: (id: string) => call<UserFeedbackDetailResponse>("GET", `/api/me/feedback/${encodeURIComponent(id)}`),
  /** 在一条反馈下回复。 */
  reply: (id: string, body: string) =>
    call<UserFeedbackDetailResponse>("POST", `/api/me/feedback/${encodeURIComponent(id)}/messages`, { body }),
  submit: async (body: string, files: File[]): Promise<SubmitFeedbackResponse> => {
    const formData = new FormData();
    formData.set("body", body);
    for (const file of files) formData.append("files", file, file.name);
    let response: Response;
    try {
      response = await fetch("/api/me/feedback", { method: "POST", credentials: "same-origin", body: formData });
    } catch {
      throw new ApiFailure(0, "network_error");
    }
    if (!response.ok) return errorFailure(response);
    return (await response.json()) as SubmitFeedbackResponse;
  },
};