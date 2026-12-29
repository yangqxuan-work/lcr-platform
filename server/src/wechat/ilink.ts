import { randomBytes, randomUUID } from "node:crypto";
import type { ChannelHandlers, ChannelSecret, InboundMessage, LoginPoll, LoginTicket, RunningChannel, WechatChannel } from "./types.ts";

// 微信 iLink Bot 通道，按 pi-wechat-assistant 0.6.7 审计过的文本收发协议自己实现：
// 只做扫码登录、长轮询收文字、发文字。图片、文件、语音、typing 一律不做。
// 没有用那个包本身：它按 Pi 终端扩展设计，状态落在 $HOME，不适合多用户服务（见 docs/微信接入.md）。
// 协议级用模拟服务验证过，没有对真实微信验证过；默认不启用，需 LCR_WECHAT_CHANNEL=ilink。

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const CHANNEL_VERSION = "1.0.0";
const POLL_TIMEOUT_MS = 40_000;
const MAX_CONSECUTIVE_ERRORS = 8;

type Json = Record<string, unknown>;

/** 服务端返回的地址只接受 weixin.qq.com 下的 https，防止被诱导把 token 发到别处。 */
export function isAllowedBaseUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && (url.hostname === "weixin.qq.com" || url.hostname.endsWith(".weixin.qq.com"));
  } catch {
    return false;
  }
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

class ApiError extends Error {
  readonly code: number | undefined;
  constructor(code: number | undefined) {
    super("ilink api error");
    this.code = code;
  }
}

export interface IlinkOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Handle {
  qrcode: string;
  baseUrl: string;
}

export class IlinkChannel implements WechatChannel {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: IlinkOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  unavailableReason(): null {
    return null;
  }

  private async json(url: URL, init: RequestInit, timeoutMs: number): Promise<Json> {
    const response = await this.fetchImpl(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    const body = (text ? JSON.parse(text) : {}) as Json;
    const code = typeof body.errcode === "number" ? body.errcode : typeof body.ret === "number" && body.ret !== 0 ? body.ret : undefined;
    if (!response.ok || code !== undefined) throw new ApiError(code);
    return body;
  }

  async beginLogin(): Promise<LoginTicket> {
    const body = await this.json(new URL("/ilink/bot/get_bot_qrcode?bot_type=3", this.baseUrl), { method: "GET" }, 15_000);
    const qr = str(body.qrcode_img_content);
    const qrcode = str(body.qrcode);
    if (!qr || !qrcode) throw new Error("bad qr response");
    return { qr, handle: { qrcode, baseUrl: this.baseUrl } satisfies Handle };
  }

  async pollLogin(ticket: LoginTicket): Promise<LoginPoll> {
    const handle = ticket.handle as Handle;
    const url = new URL(`/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(handle.qrcode)}`, handle.baseUrl);
    const body = await this.json(url, { method: "GET", headers: { "iLink-App-ClientVersion": "1" } }, 15_000);
    const status = str(body.status);
    if (status === "scaned") return { kind: "scanned" };
    if (status === "expired") return { kind: "expired" };
    if (status === "scaned_but_redirect") {
      const redirect = `https://${str(body.redirect_host)}`;
      if (isAllowedBaseUrl(redirect)) handle.baseUrl = redirect;
      return { kind: "scanned" };
    }
    if (status !== "confirmed") return { kind: "wait" };
    const baseUrl = str(body.baseurl) || handle.baseUrl;
    const token = str(body.bot_token);
    const peerId = str(body.ilink_user_id);
    const accountId = str(body.ilink_bot_id);
    if (!token || !peerId || !accountId || !isAllowedBaseUrl(baseUrl)) throw new Error("bad confirm response");
    return { kind: "confirmed", secret: { token, baseUrl }, peerId, accountId };
  }

  async start(secret: ChannelSecret, peerId: string, handlers: ChannelHandlers): Promise<RunningChannel> {
    const token = secret.token ?? "";
    const baseUrl = secret.baseUrl ?? "";
    if (!token || !isAllowedBaseUrl(baseUrl)) throw new Error("bad secret");
    const uin = Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString("base64");
    const headers = { "content-type": "application/json", AuthorizationType: "ilink_bot_token", Authorization: `Bearer ${token}`, "X-WECHAT-UIN": uin };
    const post = (endpoint: string, body: Json, timeoutMs: number, signal?: AbortSignal) =>
      this.json(new URL(endpoint, baseUrl), { method: "POST", headers, body: JSON.stringify({ ...body, base_info: { channel_version: CHANNEL_VERSION } }), signal }, timeoutMs);

    const abort = new AbortController();
    let contextToken: string | undefined;
    let cursor = "";
    let stopped = false;
    const seen = new Set<string>();

    const closed = (reason: "login_expired" | "network") => {
      if (stopped) return;
      stopped = true;
      abort.abort();
      handlers.onClosed(reason);
    };

    const loop = async () => {
      let errors = 0;
      while (!stopped) {
        try {
          const body = await post("/ilink/bot/getupdates", { get_updates_buf: cursor }, POLL_TIMEOUT_MS, abort.signal);
          errors = 0;
          cursor = str(body.get_updates_buf) || cursor;
          for (const raw of Array.isArray(body.msgs) ? (body.msgs as Json[]) : []) {
            const message = this.normalize(raw, peerId);
            if (!message) continue;
            const token = str(raw.context_token);
            if (token) contextToken = token;
            if (message.id && seen.has(message.id)) continue;
            if (message.id) seen.add(message.id);
            if (seen.size > 5_000) seen.clear();
            handlers.onMessage(message);
          }
        } catch (error) {
          if (stopped) return;
          if (error instanceof ApiError && error.code === -14) return closed("login_expired");
          errors += 1;
          if (errors >= MAX_CONSECUTIVE_ERRORS) return closed("network");
          await this.sleep(Math.min(10_000, 1_000 * errors));
        }
      }
    };

    const sendOnce = (text: string, context: string | undefined) =>
      post("/ilink/bot/sendmessage", {
        msg: { from_user_id: "", to_user_id: peerId, client_id: randomUUID(), message_type: 2, message_state: 2, context_token: context, item_list: [{ type: 1, text_item: { text } }] },
      }, 15_000);

    await post("/ilink/bot/msg/notifystart", {}, 10_000).catch(() => undefined);
    void loop();

    return {
      send: async (target, text) => {
        if (target !== peerId) throw new Error("only the bound user");
        if (stopped) throw new Error("stopped");
        try {
          await sendOnce(text, contextToken);
        } catch (error) {
          if (contextToken && error instanceof ApiError && error.code === -2) await sendOnce(text, undefined);
          else throw error;
        }
      },
      stop: async () => {
        if (stopped) return;
        stopped = true;
        abort.abort();
        await post("/ilink/bot/msg/notifystop", {}, 5_000).catch(() => undefined);
      },
    };
  }

  /** 只收扫码绑定那个用户发来的文字消息（含语音转写的文字），其余一律丢弃。 */
  private normalize(raw: Json, peerId: string): InboundMessage | null {
    if (raw.message_type !== 1 || str(raw.from_user_id) !== peerId || !peerId) return null;
    const parts: string[] = [];
    for (const item of Array.isArray(raw.item_list) ? (raw.item_list as Json[]) : []) {
      const text = item.type === 1 ? str((item.text_item as Json | undefined)?.text) : item.type === 3 ? str((item.voice_item as Json | undefined)?.text) : "";
      if (text.trim()) parts.push(text.trim());
    }
    if (parts.length === 0) return null;
    return { id: String(raw.message_id ?? ""), senderId: peerId, text: parts.join("\n"), createdAt: typeof raw.create_time_ms === "number" ? raw.create_time_ms : Date.now() };
  }
}
