import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PkulawUnavailable, type CitationCheck, type CitationInput, type PkulawArticle, type PkulawClient } from "../src/pkulaw/client.ts";

// 测试用的北大法宝：一个直接实现 PkulawClient 的假客户端，一个模拟 MCP 服务端的假 fetch。
// 假 Token 刻意写得很显眼，用来检查它没有漏到错误信息、浏览器响应和大模型工具输出里。

export const FAKE_TOKEN = "tok-SECRET-pkulaw-0123456789";
export const MCP_URL = "https://apim-gateway.example.test/mcp-law-agg/mcp";
const LINK = "https://www.pkulaw.com/chl/3b70bb09d2971662bdfb.html?way=mcp";

export function article(partial: Partial<PkulawArticle> & { law: string; article: string }): PkulawArticle {
  return {
    id: `${partial.law}#${partial.article}`,
    kind: "法律",
    text: `${partial.article} 条文内容。`,
    issued_by: "全国人大常委会",
    url: LINK,
    status: "现行有效",
    ...partial,
  };
}

export const THEFT_264 = article({
  id: "gid264#第二百六十四条",
  law: "中华人民共和国刑法(2023修正)",
  article: "第二百六十四条",
  text: "第二百六十四条　盗窃公私财物，数额较大的，或者多次盗窃、入户盗窃、携带凶器盗窃、扒窃的，处三年以下有期徒刑、拘役或者管制，并处或者单处罚金。",
});
export const THEFT_JUDICIAL = article({
  id: "gid-sf#第三条",
  law: "最高人民法院、最高人民检察院关于办理盗窃刑事案件适用法律若干问题的解释",
  article: "第三条",
  kind: "司法解释",
  text: "第三条　二年内盗窃三次以上的，应当认定为“多次盗窃”。",
  issued_by: "最高人民法院等",
});

export interface FakePkulaw extends PkulawClient {
  searches: { query: string; size: number | undefined }[];
  gets: { law: string; article: string }[];
  verifies: CitationInput[][];
  failWith: PkulawUnavailable | null;
}

/** 假客户端：检索返回固定的几条，查条文只认刑法第 264 条，核验只认这一条。 */
export function createFakePkulaw(results: PkulawArticle[] = [THEFT_264, THEFT_JUDICIAL]): FakePkulaw {
  const fake: FakePkulaw = {
    searches: [],
    gets: [],
    verifies: [],
    failWith: null,
    searchArticles: async (query, size) => {
      if (fake.failWith) throw fake.failWith;
      fake.searches.push({ query, size });
      return results;
    },
    getArticle: async (law, art) => {
      if (fake.failWith) throw fake.failWith;
      fake.gets.push({ law, article: art });
      return law.includes("刑法") && (art === "第二百六十四条" || art === "264") ? THEFT_264 : null;
    },
    verifyCitations: async (items): Promise<CitationCheck[]> => {
      if (fake.failWith) throw fake.failWith;
      fake.verifies.push(items);
      return items.map((item) =>
        item.law_title.includes("刑法") && item.article_number === "第二百六十四条"
          ? { ...item, status: "matched" as const, note: null, article: THEFT_264 }
          : { ...item, status: "not_found" as const, note: `未找到「${item.law_title}」${item.article_number}。`, article: null },
      );
    },
  };
  return fake;
}

export function writeConfig(extra: Record<string, unknown> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pkulaw-test-"));
  const file = path.join(dir, "pkulaw.json");
  const config = { mcpServers: { "pkulaw-search": { url: MCP_URL, headers: { Authorization: `Bearer ${FAKE_TOKEN}` } }, ...extra } };
  fs.writeFileSync(file, JSON.stringify(config));
  return file;
}

export interface FakeMcpOptions {
  /** 用 SSE 返回，否则用 JSON。 */
  sse?: boolean;
  /** 第一次 tools/call 返回 404，模拟会话过期。 */
  expireSessionOnce?: boolean;
  /** 所有请求返回这个 HTTP 状态。 */
  status?: number;
  /** 直接抛网络错误，错误信息里带着 Token。 */
  networkError?: boolean;
  /** tools/call 的结果；默认按工具名返回固定内容。 */
  tools?: Record<string, (args: Record<string, unknown>) => { structured?: unknown; isError?: boolean }>;
}

export interface FakeMcp {
  fetch: typeof fetch;
  requests: { method: string; tool?: string; args?: Record<string, unknown>; headers: Record<string, string> }[];
  inits: number;
  toolCalls: number;
}

const SEARCH_ITEM = {
  gid: "3b70bb09d2971662bdfb",
  law_title: "中华人民共和国刑法(2023修正)",
  article_content: THEFT_264.text,
  article_number: "264.0",
  article_label: "第二百六十四条",
  timeliness: "现行有效",
  effectiveness: "法律",
  issue_department: "全国人大常委会",
  citation: LINK,
};

const DEFAULT_TOOLS: NonNullable<FakeMcpOptions["tools"]> = {
  search_law_articles: () => ({ structured: { result: [SEARCH_ITEM] } }),
  get_law_article: (args) =>
    String(args.law_title).includes("刑法")
      ? {
          structured: {
            law_title: SEARCH_ITEM.law_title,
            article_label: "第二百六十四条",
            article_content: SEARCH_ITEM.article_content,
            timeliness: "现行有效",
            effectiveness: ["法律"],
            issue_department: ["全国人大常委会"],
            gid: SEARCH_ITEM.gid,
            citation: { url: LINK },
          },
        }
      : { isError: true },
  verify_law_citations: (args) => {
    const items = args.answer_law as { law_title: string; article_number: string }[];
    const ok = (item: { law_title: string; article_number: string }) => item.law_title.includes("刑法") && item.article_number === "第二百六十四条";
    return {
      structured: {
        articles: [{ ...SEARCH_ITEM, citation: { url: LINK } }],
        checks: items.map((item, i) => ({
          source: "answer_law",
          input_index: i,
          check_status: ok(item) ? "matched" : "not_found",
          article_indexes: ok(item) ? [0] : [],
          note: ok(item) ? null : "未找到这一条。",
        })),
      },
    };
  },
};

export function createFakeMcp(options: FakeMcpOptions = {}): FakeMcp {
  const tools = { ...DEFAULT_TOOLS, ...options.tools };
  let expired = false;
  const state: FakeMcp = { fetch: undefined as never, requests: [], inits: 0, toolCalls: 0 };
  state.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    if (options.networkError) throw new TypeError(`connect failed with Authorization: Bearer ${FAKE_TOKEN}`);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const body = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    state.requests.push({ method: body.method, tool: body.params?.name, args: body.params?.arguments, headers });
    if (options.status) return new Response("denied", { status: options.status });
    const reply = (payload: unknown, extra: Record<string, string> = {}) => {
      const text = options.sse ? `event: message\ndata: ${JSON.stringify(payload)}\n\n` : JSON.stringify(payload);
      return new Response(text, { status: 200, headers: { "content-type": options.sse ? "text/event-stream" : "application/json", ...extra } });
    };
    if (body.method === "initialize") {
      state.inits += 1;
      return reply({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }, { "mcp-session-id": `s${state.inits}` });
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (options.expireSessionOnce && !expired) {
      expired = true;
      return new Response("unknown session", { status: 404 });
    }
    state.toolCalls += 1;
    const handler = tools[body.params?.name ?? ""];
    if (!handler) return reply({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown tool" } });
    const out = handler(body.params?.arguments ?? {});
    return reply({ jsonrpc: "2.0", id: body.id, result: { isError: out.isError === true, content: [{ type: "text", text: "text" }], structuredContent: out.structured } });
  }) as typeof fetch;
  return state;
}
