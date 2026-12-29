import fs from "node:fs";
import type { LegalStatute } from "@lcr/shared";

// 北大法宝（pkulaw-search）的 MCP 客户端，只由后端使用。
// Token 只在第一次调用时从配置文件读进内存，不写日志、不进错误信息、不返回给浏览器和大模型。

export type PkulawFailure = "disabled" | "budget" | "auth" | "network" | "protocol";

/** 对外只有固定的一句话；原因码只供测试和排查，不含上游返回的任何文字。 */
export class PkulawUnavailable extends Error {
  readonly reason: PkulawFailure;
  constructor(reason: PkulawFailure) {
    super("法条服务暂时不可用");
    this.name = "PkulawUnavailable";
    this.reason = reason;
  }
}

/** 一条法条，字段和浏览器看到的 LegalStatute 一致，再加上时效性，筛选用。 */
export interface PkulawArticle extends LegalStatute {
  status: string;
}

export interface CitationInput {
  law_title: string;
  article_number: string;
}

export interface CitationCheck extends CitationInput {
  status: "matched" | "not_found" | "uncertain";
  note: string | null;
  article: PkulawArticle | null;
}

export interface PkulawClient {
  searchArticles(queryText: string, size?: number): Promise<PkulawArticle[]>;
  /** 精确查一条；查不到返回 null。 */
  getArticle(lawTitle: string, articleNumber: string): Promise<PkulawArticle | null>;
  verifyCitations(items: CitationInput[]): Promise<CitationCheck[]>;
}

export interface PkulawOptions {
  configFile: string;
  maxCallsPerHour: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  cacheTtlMs?: number;
}

const SERVER_NAME = "pkulaw-search";
const HOUR_MS = 3_600_000;
const MAX_CACHE = 500;
const LINK_PREFIX = "https://www.pkulaw.com/";

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const strList = (value: unknown): string => (Array.isArray(value) ? value.filter((v) => typeof v === "string").join("、") : str(value));

function safeLink(value: unknown): string {
  const raw = isRecord(value) ? str(value.url) : str(value);
  return raw.startsWith(LINK_PREFIX) ? raw : "";
}

/** 同时兼容 JSON 和 SSE 两种响应体。 */
export function parseRpcBody(contentType: string, text: string): Json | null {
  if (contentType.includes("text/event-stream")) {
    const messages: Json[] = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
      if (!data) continue;
      try {
        const parsed: unknown = JSON.parse(data);
        if (isRecord(parsed)) messages.push(parsed);
      } catch {
        // 跳过无法解析的事件
      }
    }
    return messages.find((m) => m.id !== undefined) ?? messages[0] ?? null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function toArticle(item: Json): PkulawArticle | null {
  const text = str(item.article_content);
  const label = str(item.article_label);
  if (!text || !label) return null;
  const gid = str(item.gid);
  return {
    id: `${gid || str(item.law_title)}#${label}`,
    law: str(item.law_title),
    article: label,
    kind: strList(item.effectiveness),
    text,
    issued_by: strList(item.issue_department),
    url: safeLink(item.citation),
    status: str(item.timeliness),
  };
}

interface Endpoint {
  url: string;
  headers: Record<string, string>;
}

function loadEndpoint(configFile: string): Endpoint {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configFile, "utf8"));
  } catch {
    throw new PkulawUnavailable("disabled");
  }
  const server = isRecord(raw) && isRecord(raw.mcpServers) ? raw.mcpServers[SERVER_NAME] : null;
  if (!isRecord(server) || !str(server.url).startsWith("https://")) throw new PkulawUnavailable("disabled");
  const headers: Record<string, string> = {};
  if (isRecord(server.headers)) for (const [key, value] of Object.entries(server.headers)) if (typeof value === "string") headers[key] = value;
  if (!headers.Authorization && !headers.authorization) throw new PkulawUnavailable("disabled");
  return { url: str(server.url), headers };
}

interface ToolOutcome {
  isError: boolean;
  data: Json;
}

export function createPkulawClient(options: PkulawOptions): PkulawClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const cacheTtlMs = options.cacheTtlMs ?? HOUR_MS;
  let endpoint: Endpoint | null = null;
  let session: string | null = null;
  let opening: Promise<void> | null = null;
  let nextId = 0;
  const calls: number[] = [];
  const cache = new Map<string, { at: number; value: ToolOutcome }>();

  async function post(body: Json, withSession: boolean): Promise<{ status: number; body: Json | null; session: string | null }> {
    endpoint ??= loadEndpoint(options.configFile);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...endpoint.headers,
    };
    if (withSession && session) headers["mcp-session-id"] = session;
    let response: Response;
    try {
      response = await fetchImpl(endpoint.url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new PkulawUnavailable("network");
    }
    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new PkulawUnavailable("network");
    }
    return { status: response.status, body: parseRpcBody(response.headers.get("content-type") ?? "", text), session: response.headers.get("mcp-session-id") };
  }

  async function open(): Promise<void> {
    const init = await post(
      { jsonrpc: "2.0", id: ++nextId, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "lcr-platform", version: "0.1.0" } } },
      false,
    );
    if (init.status === 401 || init.status === 403) throw new PkulawUnavailable("auth");
    if (init.status >= 400 || !init.body || init.body.error) throw new PkulawUnavailable("protocol");
    session = init.session;
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, true).catch(() => undefined);
  }

  async function ensureSession(): Promise<void> {
    if (session) return;
    opening ??= open().finally(() => {
      opening = null;
    });
    await opening;
  }

  function spendCall(): void {
    const cutoff = now() - HOUR_MS;
    while (calls.length > 0 && calls[0]! <= cutoff) calls.shift();
    if (calls.length >= options.maxCallsPerHour) throw new PkulawUnavailable("budget");
    calls.push(now());
  }

  async function callTool(tool: string, args: Json): Promise<ToolOutcome> {
    const key = `${tool}:${JSON.stringify(args)}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < cacheTtlMs) return hit.value;
    spendCall();
    const request = () => post({ jsonrpc: "2.0", id: ++nextId, method: "tools/call", params: { name: tool, arguments: args } }, true);
    await ensureSession();
    let reply = await request();
    if (reply.status === 404 || /session/i.test(JSON.stringify(reply.body?.error ?? ""))) {
      session = null;
      await ensureSession();
      reply = await request();
    }
    if (reply.status === 401 || reply.status === 403) throw new PkulawUnavailable("auth");
    if (reply.status >= 400 || !reply.body || reply.body.error !== undefined || !isRecord(reply.body.result)) throw new PkulawUnavailable("protocol");
    const result = reply.body.result;
    let data: Json | null = isRecord(result.structuredContent) ? result.structuredContent : null;
    if (!data && Array.isArray(result.content)) {
      for (const part of result.content) {
        if (!isRecord(part) || typeof part.text !== "string") continue;
        try {
          const parsed: unknown = JSON.parse(part.text);
          if (isRecord(parsed)) data = parsed;
        } catch {
          // 纯文本内容，不是 JSON
        }
      }
    }
    const outcome: ToolOutcome = { isError: result.isError === true, data: data ?? {} };
    if (!outcome.isError && data) {
      if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string);
      cache.set(key, { at: now(), value: outcome });
    }
    return outcome;
  }

  return {
    async searchArticles(queryText, size = 12) {
      const { isError, data } = await callTool("search_law_articles", {
        query_text: queryText,
        size: Math.min(20, Math.max(5, size)),
        timeliness: "现行有效",
        library: "中央",
      });
      if (isError || !Array.isArray(data.result)) return [];
      return data.result.filter(isRecord).map(toArticle).filter((article): article is PkulawArticle => article !== null);
    },

    async getArticle(lawTitle, articleNumber) {
      const { isError, data } = await callTool("get_law_article", { law_title: lawTitle, article_number: articleNumber });
      return isError ? null : toArticle(data);
    },

    async verifyCitations(items) {
      if (items.length === 0) return [];
      const { isError, data } = await callTool("verify_law_citations", { answer_law: items, user_law: [] });
      if (isError) throw new PkulawUnavailable("protocol");
      const articles = (Array.isArray(data.articles) ? data.articles : []).map((item) => (isRecord(item) ? toArticle(item) : null));
      const checks = (Array.isArray(data.checks) ? data.checks : []).filter(isRecord);
      return items.map((item, index) => {
        const check = checks.find((c) => c.input_index === index && c.source === "answer_law") ?? checks.find((c) => c.input_index === index);
        const status = check?.check_status === "matched" ? "matched" : check?.check_status === "not_found" || !check ? "not_found" : "uncertain";
        const first = Array.isArray(check?.article_indexes) ? check.article_indexes[0] : undefined;
        const article = status === "matched" && typeof first === "number" ? (articles[first] ?? null) : null;
        return { ...item, status, note: check && typeof check.note === "string" ? check.note : null, article };
      });
    },
  };
}
