// 对话审计的管理接口（批 E）：/api/admin/chat-audit/*，只有 admin 角色能调用。
// 查正文会写一条 admin.chat_audit.view 到现有 audit_events（detail 只放 sessionId）。

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { FastifyInstance } from "fastify";
import type {
  ChatAuditBodyEntry,
  ChatAuditBodyResponse,
  ChatAuditListResponse,
  ChatAuditSessionResponse,
  ChatAuditStatsResponse,
} from "@lcr/shared";
import type { Database } from "../db.ts";
import { audit } from "../auth/store.ts";
import { AuthFailure, sendError } from "../auth/routes.ts";
import { CHAT_AUDIT_BODY_RETENTION_DAYS } from "./recorder.ts";
import {
  findAuditSession,
  getAuditPurgeAt,
  listAuditDaily,
  listAuditEvents,
  listAuditSessions,
  toAuditSession,
  totalAuditBodyBytes,
} from "./store.ts";

export interface ChatAuditRoutesDeps {
  db: Database;
  auditDir: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** 会话 id 只允许这些字符（与录音器写文件一致），防止路径穿越。 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;

const sessionParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", maxLength: 100 } },
} as const;

const listSchema = {
  querystring: {
    type: "object",
    additionalProperties: false,
    properties: {
      userId: { type: "string", maxLength: 64 },
      from: { type: "integer", minimum: 0 },
      to: { type: "integer", minimum: 0 },
      tool: { type: "string", maxLength: 100 },
      status: { type: "string", enum: ["ok", "error", "aborted"] },
      caseFile: { type: "string", maxLength: 200 },
      limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      cursor: { type: "string", maxLength: 200 },
    },
  },
} as const;

const bodySchema = {
  params: sessionParams,
  querystring: {
    type: "object",
    additionalProperties: false,
    properties: {
      offset: { type: "integer", minimum: 0, default: 0 },
      limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
    },
  },
} as const;

const statsSchema = {
  querystring: {
    type: "object",
    additionalProperties: false,
    properties: {
      days: { type: "integer", minimum: 1, maximum: 3660, default: 30 },
    },
  },
} as const;

function dayKey(input: number): string {
  const d = new Date(input);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

export async function registerChatAuditRoutes(app: FastifyInstance, { db, auditDir }: ChatAuditRoutesDeps): Promise<void> {
  await app.register(async (scope) => {
    scope.addHook("onRequest", async (request, reply) => {
      if (request.user?.role !== "admin") return sendError(reply, 403, "forbidden");
    });

    scope.get<{ Querystring: {
      userId?: string;
      from?: number;
      to?: number;
      tool?: string;
      status?: "ok" | "error" | "aborted";
      caseFile?: string;
      limit: number;
      cursor?: string;
    } }>("/sessions", { schema: listSchema }, async (request): Promise<ChatAuditListResponse> => {
      const query = request.query;
      let before: { lastAt: number; sessionId: string } | undefined;
      if (query.cursor !== undefined) {
        const separator = query.cursor.indexOf(":");
        const lastAt = Number(separator >= 0 ? query.cursor.slice(0, separator) : NaN);
        const sessionId = separator >= 0 ? query.cursor.slice(separator + 1) : "";
        if (!Number.isInteger(lastAt) || !SESSION_ID_RE.test(sessionId)) throw new AuthFailure(400, "bad_request");
        before = { lastAt, sessionId };
      }
      const rows = listAuditSessions(db, {
        userId: query.userId,
        from: query.from,
        to: query.to,
        tool: query.tool,
        status: query.status,
        caseFile: query.caseFile,
        limit: query.limit,
        before,
      });
      const hasMore = rows.length > query.limit;
      const items = (hasMore ? rows.slice(0, query.limit) : rows).map(toAuditSession);
      const last = items.at(-1);
      return { items, nextCursor: hasMore && last ? `${last.lastAt}:${last.sessionId}` : null };
    });

    scope.get<{ Params: { id: string } }>("/sessions/:id", { schema: { params: sessionParams } }, async (request): Promise<ChatAuditSessionResponse> => {
      const row = findAuditSession(db, request.params.id);
      if (!row) throw new AuthFailure(404, "chat_audit_not_found");
      return { session: toAuditSession(row), events: listAuditEvents(db, request.params.id) };
    });

    scope.get<{ Params: { id: string }; Querystring: { offset: number; limit: number } }>(
      "/sessions/:id/body",
      { schema: bodySchema },
      async (request): Promise<ChatAuditBodyResponse> => {
        const { id } = request.params;
        if (!SESSION_ID_RE.test(id)) throw new AuthFailure(400, "bad_request");
        const row = findAuditSession(db, id);
        if (!row) throw new AuthFailure(404, "chat_audit_not_found");
        const file = path.join(auditDir, dayKey(row.started_at).slice(0, 7), `${id}.jsonl.gz`);
        // 管理员查正文本身也记录一条审计（detail 只放 sessionId）。
        audit(db, { type: "admin.chat_audit.view", actorId: request.user!.id, userId: row.user_id, detail: { sessionId: id } });
        if (row.body_available !== 1) throw new AuthFailure(410, "chat_audit_body_expired");
        let gz: Buffer;
        try {
          gz = await fs.promises.readFile(file);
        } catch {
          throw new AuthFailure(410, "chat_audit_body_expired");
        }
        const entries: ChatAuditBodyEntry[] = [];
        for (const line of zlib.gunzipSync(gz).toString("utf8").split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as ChatAuditBodyEntry;
            if (typeof parsed?.seq === "number" && parsed?.event !== undefined) entries.push(parsed);
          } catch {
            // 单个脏行跳过，不影响其余记录。
          }
        }
        const { offset, limit } = request.query;
        return {
          entries: entries.slice(offset, offset + limit),
          total: entries.length,
          nextOffset: offset + limit < entries.length ? offset + limit : null,
        };
      },
    );

    scope.get<{ Querystring: { days: number } }>("/stats", { schema: statsSchema }, async (request): Promise<ChatAuditStatsResponse> => {
      const days = request.query.days;
      const fromDay = dayKey(Date.now() - (days - 1) * DAY_MS);
      const daily = listAuditDaily(db, fromDay);
      return {
        daily,
        totalBodyBytes: totalAuditBodyBytes(db),
        retentionDays: CHAT_AUDIT_BODY_RETENTION_DAYS,
        lastPurgeAt: getAuditPurgeAt(db),
      };
    });
  }, { prefix: "/api/admin/chat-audit" });
}