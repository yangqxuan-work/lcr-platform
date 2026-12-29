import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  FEEDBACK_BODY_MAX_LENGTH,
  FEEDBACK_MAX_FILES,
  FEEDBACK_MAX_MESSAGES,
  FEEDBACK_REPLY_MAX_LENGTH,
  type AdminFeedbackListResponse,
  type AdminFeedbackResponse,
  type FeedbackStatus,
  type ReplyFeedbackRequest,
  type SubmitFeedbackResponse,
  type UpdateFeedbackRequest,
  type UserFeedbackDetailResponse,
  type UserFeedbackListResponse,
} from "@lcr/shared";
import type { ServerConfig } from "../config.ts";
import type { Database } from "../db.ts";
import { contentDisposition, parseMultipart, UPLOAD_BODY_LIMIT } from "../agent/files.ts";
import { randomId } from "../auth/crypto.ts";
import { sendError } from "../auth/routes.ts";
import { audit } from "../auth/store.ts";
import { checkFeedbackUpload, cleanFeedbackBody, extensionOf, summarizeFeedback } from "./validate.ts";
import {
  countFeedbackMessages,
  createFeedback,
  deleteFeedback,
  getAdminFeedback,
  getCreatedFeedback,
  getFeedbackFile,
  getUserFeedback,
  insertFeedbackMessage,
  listAdminFeedback,
  listFeedbackMessages,
  listUserFeedback,
  markFeedbackRead,
  recentFeedbackTimes,
  setFeedbackStatus,
  toUserDetailItem,
} from "./store.ts";

// 用户反馈：销售在设置页提交问题/建议（可带附件），管理员在 /api/admin/feedback 下查看、下载、处理。
// 附件规则和对话附件一致，但不做文字提取。

const HOUR_MS = 60 * 60 * 1000;
/** 每用户每小时最多提交的反馈条数，用历史记录数出来。 */
const FEEDBACK_HOURLY_LIMIT = 10;
const PAGE_LIMIT = 50;

const MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

const idParams = {
  type: "object",
  properties: { id: { type: "string", minLength: 1, maxLength: 64 } },
  required: ["id"],
  additionalProperties: false,
} as const;

const fileParams = {
  type: "object",
  properties: { id: { type: "string", minLength: 1, maxLength: 64 }, fileId: { type: "string", minLength: 1, maxLength: 64 } },
  required: ["id", "fileId"],
  additionalProperties: false,
} as const;

const listQuery = {
  type: "object",
  properties: {
    status: { enum: ["new", "handled"] },
    cursor: { type: "string", minLength: 1, maxLength: 64 },
    limit: { type: "integer", minimum: 1, maximum: PAGE_LIMIT },
  },
  additionalProperties: false,
} as const;

const updateBody = {
  type: "object",
  properties: { status: { enum: ["new", "handled"] } },
  required: ["status"],
  additionalProperties: false,
} as const;

// 回复正文走和提交一样的清洗，再按字符数查 1..2000 上限；JSON schema 只查类型。
const replyBody = {
  type: "object",
  properties: { body: { type: "string" } },
  required: ["body"],
  additionalProperties: false,
} as const;

/** 先写临时文件再改名，避免半截文件；0600，只给进程自己读。 */
function writeAtomic(file: string, data: Buffer): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export async function registerFeedbackRoutes(app: FastifyInstance, { db, config }: { db: Database; config: ServerConfig }): Promise<void> {
  const feedbackDir = path.join(config.dataDir, "feedback");

  // 用户接口：附件和正文一起用 multipart 提交，所以在这个作用域里单独注册收 buffer 的解析器。
  await app.register(async (scope) => {
    scope.addContentTypeParser("multipart/form-data", { parseAs: "buffer", bodyLimit: UPLOAD_BODY_LIMIT }, (_request, body, done) => {
      done(null, body);
    });
    scope.setErrorHandler((error, _request, reply) => {
      if ((error as { code?: unknown }).code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        return sendError(reply, 413, "too_many_files");
      }
      throw error;
    });

    scope.post<{ Reply: SubmitFeedbackResponse }>("/api/me/feedback", async (request, reply) => {
      const userId = request.user!.id;

      // 每用户每小时最多 10 条，用 SQL 数一下（全局限流拿不到登录用户）。
      const times = recentFeedbackTimes(db, userId, Date.now() - HOUR_MS, FEEDBACK_HOURLY_LIMIT);
      if (times.length >= FEEDBACK_HOURLY_LIMIT) {
        const retryAfter = Math.max(1, Math.ceil((times[times.length - 1] + HOUR_MS - Date.now()) / 1000));
        return sendError(reply, 429, "too_many_attempts", retryAfter);
      }

      const { fields, files } = parseMultipart(request.body as Buffer, request.headers["content-type"]);
      const body = cleanFeedbackBody(fields.body ?? "");
      if (!body) return sendError(reply, 400, "feedback_empty");
      if ([...body].length > FEEDBACK_BODY_MAX_LENGTH) return sendError(reply, 400, "feedback_too_long");

      if (files.length > FEEDBACK_MAX_FILES) return sendError(reply, 413, "too_many_files");
      const prepared: { stored: string; displayName: string; size: number; mime: string; data: Buffer }[] = [];
      for (const file of files) {
        const { displayName } = checkFeedbackUpload(file);
        const ext = extensionOf(displayName);
        prepared.push({ stored: `${randomId("fb")}${ext}`, displayName, size: file.data.length, mime: MIME_BY_EXT[ext] ?? "application/octet-stream", data: file.data });
      }

      const id = randomId("fb");
      const dir = path.join(feedbackDir, id);
      for (const file of prepared) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeAtomic(path.join(dir, file.stored), file.data);
      }
      try {
        createFeedback(db, { id, userId, body, files: prepared.map(({ stored, displayName, size, mime }) => ({ storedName: stored, displayName, size, mime })) });
      } catch (error) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw error;
      }

      // 审计只记条数和总大小，不记正文、不记文件名。
      audit(db, {
        type: "feedback.submit",
        actorId: userId,
        userId,
        ip: request.ip,
        detail: { attachments: prepared.length, bytes: prepared.reduce((sum, file) => sum + file.size, 0) },
      });
      return reply.code(201).send({
        item: { id, createdAt: Date.now(), body, summary: summarizeFeedback(body), status: "new", attachmentCount: prepared.length, messageCount: 0, unread: false },
      });
    });

    scope.get<{ Reply: UserFeedbackListResponse }>("/api/me/feedback", async (request) => {
      return listUserFeedback(db, request.user!.id);
    });

    // 对话详情：打开即算已读，未读红点按它算。
    scope.get<{ Params: { id: string }; Reply: UserFeedbackDetailResponse }>(
      "/api/me/feedback/:id",
      { schema: { params: idParams } },
      async (request, reply) => {
        const { id } = request.params;
        const row = getUserFeedback(db, id, request.user!.id);
        if (!row) return sendError(reply, 404, "feedback_not_found");
        markFeedbackRead(db, id, Date.now());
        // 刚看过，这条反馈本地不算未读。
        return { item: toUserDetailItem({ ...row, unread: 0 }, listFeedbackMessages(db, id)) };
      },
    );

    scope.post<{ Params: { id: string }; Body: ReplyFeedbackRequest; Reply: UserFeedbackDetailResponse }>(
      "/api/me/feedback/:id/messages",
      { schema: { params: idParams, body: replyBody } },
      async (request, reply) => {
        const { id } = request.params;
        if (!getUserFeedback(db, id, request.user!.id)) return sendError(reply, 404, "feedback_not_found");
        const body = cleanFeedbackBody(request.body.body ?? "");
        if (!body) return sendError(reply, 400, "feedback_reply_empty");
        if ([...body].length > FEEDBACK_REPLY_MAX_LENGTH) return sendError(reply, 400, "feedback_reply_too_long");
        if (countFeedbackMessages(db, id) >= FEEDBACK_MAX_MESSAGES) return sendError(reply, 400, "feedback_messages_full");

        insertFeedbackMessage(db, { id: randomId("fm"), feedbackId: id, authorKind: "user", authorId: request.user!.id, body });
        audit(db, {
          type: "feedback.reply",
          actorId: request.user!.id,
          userId: request.user!.id,
          ip: request.ip,
          detail: { feedbackId: id },
        });
        const row = getUserFeedback(db, id, request.user!.id)!;
        return reply.code(201).send({ item: toUserDetailItem(row, listFeedbackMessages(db, id)) });
      },
    );
  });

  // 管理端：列表、附件下载、改状态、删除，全部要求 admin 角色。
  await app.register(
    async (admin) => {
      admin.addHook("onRequest", async (request, reply) => {
        if (request.user?.role !== "admin") return sendError(reply, 403, "forbidden");
      });

      admin.get<{ Querystring: { status?: FeedbackStatus; cursor?: string; limit?: number }; Reply: AdminFeedbackListResponse }>(
        "/feedback",
        { schema: { querystring: listQuery } },
        async (request) => {
          const { status, cursor } = request.query;
          const limit = Math.min(Math.max(request.query.limit ?? 20, 1), PAGE_LIMIT);
          return listAdminFeedback(db, { status, cursor, limit });
        },
      );

      admin.patch<{ Params: { id: string }; Body: UpdateFeedbackRequest; Reply: AdminFeedbackResponse }>(
        "/feedback/:id",
        { schema: { params: idParams, body: updateBody } },
        async (request, reply) => {
          const { id } = request.params;
          if (!getCreatedFeedback(db, id)) return sendError(reply, 404, "feedback_not_found");
          // handled 记录处理人，new 清掉处理信息。
          setFeedbackStatus(db, id, request.body.status, request.user!.id);
          audit(db, {
            type: "admin.handle_feedback",
            actorId: request.user!.id,
            userId: getCreatedFeedback(db, id)!.user_id,
            ip: request.ip,
            detail: { feedbackId: id, status: request.body.status },
          });
          return { item: getAdminFeedback(db, id)! };
        },
      );

      // 管理员回复：状态自动变已处理并记录处理人（和「标记已处理」同一套字段）。
      admin.post<{ Params: { id: string }; Body: ReplyFeedbackRequest; Reply: AdminFeedbackResponse }>(
        "/feedback/:id/messages",
        { schema: { params: idParams, body: replyBody } },
        async (request, reply) => {
          const { id } = request.params;
          const existing = getCreatedFeedback(db, id);
          if (!existing) return sendError(reply, 404, "feedback_not_found");
          const body = cleanFeedbackBody(request.body.body ?? "");
          if (!body) return sendError(reply, 400, "feedback_reply_empty");
          if ([...body].length > FEEDBACK_REPLY_MAX_LENGTH) return sendError(reply, 400, "feedback_reply_too_long");
          if (countFeedbackMessages(db, id) >= FEEDBACK_MAX_MESSAGES) return sendError(reply, 400, "feedback_messages_full");

          insertFeedbackMessage(db, { id: randomId("fm"), feedbackId: id, authorKind: "admin", authorId: request.user!.id, body });
          audit(db, {
            type: "admin.feedback_reply",
            actorId: request.user!.id,
            userId: existing.user_id,
            ip: request.ip,
            detail: { feedbackId: id },
          });
          return reply.code(201).send({ item: getAdminFeedback(db, id)! });
        },
      );

      admin.delete<{ Params: { id: string } }>("/feedback/:id", { schema: { params: idParams } }, async (request, reply) => {
        const { id } = request.params;
        const existing = getCreatedFeedback(db, id);
        if (!existing) return sendError(reply, 404, "feedback_not_found");
        deleteFeedback(db, id);
        fs.rmSync(path.join(feedbackDir, id), { recursive: true, force: true });
        audit(db, {
          type: "admin.feedback_delete",
          actorId: request.user!.id,
          userId: existing.user_id,
          ip: request.ip,
          detail: { feedbackId: id, attachments: existing.attachment_count, bytes: existing.attachment_bytes },
        });
        return reply.code(204).send();
      });

      admin.get<{ Params: { id: string; fileId: string } }>("/feedback/:id/files/:fileId", { schema: { params: fileParams } }, async (request, reply) => {
        const { id, fileId } = request.params;
        const row = getFeedbackFile(db, id, fileId);
        if (!row) return sendError(reply, 404, "feedback_not_found");
        // 路径只由数据库里的两个字段拼出来，再按前缀兜底一次。
        const dir = path.resolve(feedbackDir, id);
        const file = path.resolve(dir, row.stored_name);
        if (!file.startsWith(`${dir}${path.sep}`) || !file.startsWith(`${path.resolve(feedbackDir)}${path.sep}`)) {
          return sendError(reply, 404, "feedback_not_found");
        }
        let data: Buffer;
        try {
          data = fs.readFileSync(file);
        } catch {
          return sendError(reply, 404, "feedback_not_found");
        }
        reply.header("content-type", "application/octet-stream");
        reply.header("content-disposition", contentDisposition("attachment", row.display_name));
        reply.header("x-content-type-options", "nosniff");
        reply.header("content-length", data.length);
        return reply.send(data);
      });
    },
    { prefix: "/api/admin" },
  );
}