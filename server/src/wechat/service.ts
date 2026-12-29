import type { WechatStatus } from "@lcr/shared";
import type { Database } from "../db.ts";
import { accountBoundElsewhere, deleteBinding, ensureSchema, getBinding, hashAccount, listConnected, saveBinding, SecretStore, type Binding, type FailureCode } from "./store.ts";
import type { ChannelSecret, CloseReason, InboundMessage, LoginTicket, RunningChannel, SessionHandle, SessionHost, WechatChannel } from "./types.ts";

// 微信服务：登录状态机、单连接、收到消息后走用户自己的 LCR 会话、把回复送回原微信。
// 日志里只写固定的事件码，不写消息正文、token、微信账号。

export const MAX_TEXT = 4000;
export const MAX_QUEUE = 5;
export const REPLY_CHUNK = 1800;
export const MAX_CHUNKS = 6;
const QR_MAX_REFRESH = 3;
const REPLAY_SKEW_MS = 5_000;

export const NOTICE = {
  tooLong: "这条消息太长了，请控制在 4000 字以内再发。",
  tooFast: "消息发得有点快，请稍后再试。",
  busy: "前面还有消息在处理，请稍后再发。",
  failed: "这次没有处理成功，请稍后再试。",
  truncated: "（内容较长，后面的部分请在网页里查看。）",
} as const;

export interface WechatServiceOptions {
  db: Database;
  secrets: SecretStore;
  channel: WechatChannel;
  host?: SessionHost;
  now?: () => number;
  pollIntervalMs?: number;
  replyTimeoutMs?: number;
  rate?: { max: number; windowMs: number };
  log?: (event: string) => void;
}

interface Live {
  userId: string;
  stopped: boolean;
  ticket?: LoginTicket;
  scanned: boolean;
  refreshed: number;
  timer?: ReturnType<typeof setInterval>;
  polling: boolean;
  running?: RunningChannel;
  peerId?: string;
  connectedAt: number;
  queue: InboundMessage[];
  draining: boolean;
  seen: Set<string>;
  recent: number[];
  warnedAt: number;
}

const FAILURE_TEXT: Record<FailureCode, string> = {
  login_expired: "微信登录已失效，请重新扫码连接。",
  network: "与微信的连接中断了，可以点「重连」。",
  start_failed: "没能连上微信，可以点「重连」再试一次。",
};

export class WechatService {
  private readonly lives = new Map<string, Live>();
  private readonly notes = new Map<string, string>();
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly replyTimeoutMs: number;
  private readonly rate: { max: number; windowMs: number };

  private readonly options: WechatServiceOptions;

  constructor(options: WechatServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.replyTimeoutMs = options.replyTimeoutMs ?? 300_000;
    this.rate = options.rate ?? { max: 20, windowMs: 60_000 };
    ensureSchema(options.db);
  }

  private log(event: string): void {
    this.options.log?.(event);
  }

  status(userId: string): WechatStatus {
    const reason = this.options.channel.unavailableReason();
    if (reason) return { state: "unavailable", message: `微信连接暂不可用：${reason}` };
    const live = this.lives.get(userId);
    if (live && !live.stopped && live.ticket) return { state: live.scanned ? "scanned" : "waiting_scan", qr: live.ticket.qr };
    const binding = getBinding(this.options.db, userId);
    if (binding && live?.running && !live.stopped) return { state: "connected", connected_at: binding.connected_at };
    if (binding?.state === "connected") return { state: "failed", message: FAILURE_TEXT.network };
    if (binding) return { state: "failed", message: FAILURE_TEXT[binding.last_error ?? "network"] };
    const note = this.notes.get(userId);
    return note ? { state: "failed", message: note } : { state: "none" };
  }

  async connect(userId: string): Promise<WechatStatus> {
    if (this.options.channel.unavailableReason()) return this.status(userId);
    const existing = this.lives.get(userId);
    if (existing && !existing.stopped && (existing.ticket || existing.running)) return this.status(userId);
    this.notes.delete(userId);
    await this.beginLogin(userId);
    return this.status(userId);
  }

  async reconnect(userId: string): Promise<WechatStatus> {
    if (this.options.channel.unavailableReason()) return this.status(userId);
    const stored = this.options.secrets.load(userId);
    const binding = getBinding(this.options.db, userId);
    if (!stored || !binding) return this.connect(userId);
    await this.halt(userId);
    this.notes.delete(userId);
    await this.startRunning(userId, stored.secret, stored.peerId, binding.connected_at);
    return this.status(userId);
  }

  async unbind(userId: string): Promise<WechatStatus> {
    await this.halt(userId);
    this.options.secrets.delete(userId);
    deleteBinding(this.options.db, userId);
    this.notes.delete(userId);
    return { state: "none" };
  }

  async resume(): Promise<void> {
    if (this.options.channel.unavailableReason()) return;
    for (const binding of listConnected(this.options.db)) {
      const stored = this.options.secrets.load(binding.user_id);
      if (!stored) {
        this.fail(binding.user_id, "login_expired");
        continue;
      }
      await this.startRunning(binding.user_id, stored.secret, stored.peerId, this.now());
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.lives.keys()].map((userId) => this.halt(userId)));
  }

  // ---- 登录 ----

  private newLive(userId: string): Live {
    return { userId, stopped: false, scanned: false, refreshed: 0, polling: false, connectedAt: this.now(), queue: [], draining: false, seen: new Set(), recent: [], warnedAt: 0 };
  }

  private async beginLogin(userId: string): Promise<void> {
    await this.halt(userId);
    const live = this.newLive(userId);
    try {
      live.ticket = await this.options.channel.beginLogin();
    } catch {
      this.log("login_begin_failed");
      this.notes.set(userId, FAILURE_TEXT.start_failed);
      return;
    }
    this.lives.set(userId, live);
    live.timer = setInterval(() => void this.pollLogin(live), this.pollIntervalMs);
    live.timer.unref?.();
  }

  private async pollLogin(live: Live): Promise<void> {
    if (live.polling || live.stopped || !live.ticket) return;
    live.polling = true;
    try {
      const result = await this.options.channel.pollLogin(live.ticket);
      if (live.stopped) return;
      if (result.kind === "scanned") live.scanned = true;
      else if (result.kind === "expired") await this.refreshQr(live);
      else if (result.kind === "confirmed") await this.onConfirmed(live, result.secret, result.peerId, result.accountId);
    } catch {
      this.log("login_poll_failed");
    } finally {
      live.polling = false;
    }
  }

  private async refreshQr(live: Live): Promise<void> {
    if (live.refreshed >= QR_MAX_REFRESH) {
      this.notes.set(live.userId, "二维码已过期，请重新点「连接」。");
      await this.halt(live.userId);
      return;
    }
    live.refreshed += 1;
    live.scanned = false;
    live.ticket = await this.options.channel.beginLogin();
  }

  private async onConfirmed(live: Live, secret: ChannelSecret, peerId: string, accountId: string): Promise<void> {
    if (!peerId) throw new Error("missing peer");
    clearInterval(live.timer);
    live.timer = undefined;
    live.ticket = undefined;
    if (accountBoundElsewhere(this.options.db, hashAccount(accountId), live.userId)) {
      this.notes.set(live.userId, "这个微信已经绑定了其他账号，请先在那边解绑。");
      await this.halt(live.userId);
      return;
    }
    const previous = getBinding(this.options.db, live.userId);
    const at = this.now();
    this.options.secrets.save(live.userId, { secret, peerId });
    saveBinding(this.options.db, {
      user_id: live.userId, state: "connected", account_hash: hashAccount(accountId),
      session_id: previous?.session_id ?? null, mirror: 0, last_error: null, connected_at: at, updated_at: at,
    });
    live.connectedAt = at;
    await this.startRunning(live.userId, secret, peerId, at, live);
  }

  // ---- 收消息 ----

  private async startRunning(userId: string, secret: ChannelSecret, peerId: string, connectedAt: number, reuse?: Live): Promise<void> {
    const live = reuse ?? this.newLive(userId);
    live.peerId = peerId;
    live.connectedAt = connectedAt;
    this.lives.set(userId, live);
    try {
      live.running = await this.options.channel.start(secret, peerId, {
        onMessage: (message) => this.enqueue(live, message),
        onClosed: (reason) => this.onClosed(live, reason),
      });
    } catch {
      this.log("start_failed");
      this.fail(userId, "start_failed");
      this.lives.delete(userId);
      return;
    }
    if (live.stopped) await live.running.stop().catch(() => undefined);
  }

  private onClosed(live: Live, reason: CloseReason): void {
    if (live.stopped || reason === "stopped") return;
    this.log(`closed_${reason}`);
    live.stopped = true;
    live.running = undefined;
    this.lives.delete(live.userId);
    if (reason === "login_expired") {
      this.options.secrets.delete(live.userId);
      this.fail(live.userId, "login_expired");
    } else this.fail(live.userId, "network");
  }

  private fail(userId: string, code: FailureCode): void {
    const binding = getBinding(this.options.db, userId);
    if (!binding) {
      this.notes.set(userId, FAILURE_TEXT[code]);
      return;
    }
    saveBinding(this.options.db, { ...binding, state: "failed", last_error: code, updated_at: this.now() });
  }

  private async halt(userId: string): Promise<void> {
    const live = this.lives.get(userId);
    if (!live) return;
    live.stopped = true;
    live.queue.length = 0;
    clearInterval(live.timer);
    this.lives.delete(userId);
    await live.running?.stop().catch(() => undefined);
  }

  private enqueue(live: Live, message: InboundMessage): void {
    if (live.stopped || !live.peerId) return;
    if (message.senderId !== live.peerId) return;
    const text = message.text.trim();
    if (!text) return;
    if (message.id) {
      if (live.seen.has(message.id)) return;
      live.seen.add(message.id);
      if (live.seen.size > 5_000) live.seen = new Set([message.id]);
    }
    if (message.createdAt < live.connectedAt - REPLAY_SKEW_MS) return;
    const at = this.now();
    live.recent = live.recent.filter((time) => at - time < this.rate.windowMs);
    if (live.recent.length >= this.rate.max) return this.warn(live, NOTICE.tooFast);
    live.recent.push(at);
    if (text.length > MAX_TEXT) return this.warn(live, NOTICE.tooLong);
    if (live.queue.length >= MAX_QUEUE) return this.warn(live, NOTICE.busy);
    live.queue.push({ ...message, text });
    void this.drain(live);
  }

  private warn(live: Live, text: string): void {
    const at = this.now();
    if (at - live.warnedAt < 10_000) return;
    live.warnedAt = at;
    void this.reply(live, text);
  }

  private async drain(live: Live): Promise<void> {
    if (live.draining) return;
    live.draining = true;
    try {
      for (let message = live.queue.shift(); message && !live.stopped; message = live.queue.shift()) {
        await this.handle(live, message.text);
      }
    } finally {
      live.draining = false;
    }
  }

  private async handle(live: Live, text: string): Promise<void> {
    let answer: string | null = null;
    try {
      const session = await this.session(live);
      answer = await this.ask(session, text);
    } catch {
      this.log("prompt_failed");
    }
    await this.reply(live, answer && answer.trim() ? answer : NOTICE.failed);
  }

  private async session(live: Live): Promise<SessionHandle> {
    const host = this.options.host;
    if (!host) throw new Error("no host");
    const binding = getBinding(this.options.db, live.userId);
    let session = binding?.session_id ? await host.open(live.userId, binding.session_id) : null;
    if (!session) {
      session = await host.create(live.userId);
      if (binding) saveBinding(this.options.db, { ...binding, session_id: session.id, updated_at: this.now() });
    }
    return session;
  }

  private ask(session: SessionHandle, text: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const parts: string[] = [];
      let failed = false;
      const timer = setTimeout(() => finish(new Error("timeout")), this.replyTimeoutMs);
      const off = session.onEvent((event) => {
        if (event.type === "message_end") parts.push(...assistantText(event.message));
        else if (event.type === "prompt_error") failed = true;
        else if (event.type === "prompt_done") finish(failed ? new Error("prompt_error") : null);
      });
      const finish = (error: Error | null) => {
        clearTimeout(timer);
        off();
        if (error) reject(error);
        else resolve(parts.join("\n\n"));
      };
      session.send({ type: "prompt", message: text }).catch((error: unknown) => finish(error instanceof Error ? error : new Error("send")));
    });
  }

  private async reply(live: Live, text: string): Promise<void> {
    if (live.stopped || !live.running || !live.peerId) return;
    const chunks = chunkReply(text);
    for (const chunk of chunks) {
      if (live.stopped) return;
      try {
        await live.running.send(live.peerId, chunk);
      } catch {
        this.log("reply_failed");
        return;
      }
    }
  }
}

/** 只取助手写给用户的文字块，不带思考、工具调用和工具结果。 */
export function assistantText(message: unknown): string[] {
  if (!message || typeof message !== "object") return [];
  const { role, content } = message as { role?: unknown; content?: unknown };
  if (role !== "assistant") return [];
  if (typeof content === "string") return content.trim() ? [content.trim()] : [];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string" && text.trim()) texts.push(text.trim());
    }
  }
  return texts;
}

export function chunkReply(text: string): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > REPLY_CHUNK && chunks.length < MAX_CHUNKS) {
    const cut = rest.lastIndexOf("\n", REPLY_CHUNK);
    const at = cut > REPLY_CHUNK / 2 ? cut : REPLY_CHUNK;
    chunks.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) chunks.push(chunks.length >= MAX_CHUNKS ? NOTICE.truncated : rest);
  return chunks.filter(Boolean);
}
