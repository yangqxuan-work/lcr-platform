import type { ChannelHandlers, ChannelSecret, InboundMessage, LoginPoll, LoginTicket, RunningChannel, SessionHandle, SessionHost, WechatChannel } from "../src/wechat/types.ts";

export const TOKEN = "SECRET-TOKEN-abc123";
export const PEER = "wx-peer-aaaa";

/** 可编排的假微信通道：扫码结果和收到的消息都由测试决定。 */
export class FakeChannel implements WechatChannel {
  reason: string | null = null;
  polls: LoginPoll[] = [];
  account = { accountId: "acct-1", peerId: PEER, token: TOKEN };
  begun = 0;
  started = 0;
  stopped = 0;
  failStart = false;
  sent: { peerId: string; text: string }[] = [];
  handlers: ChannelHandlers | null = null;
  lastSecret: ChannelSecret | null = null;

  unavailableReason(): string | null {
    return this.reason;
  }

  async beginLogin(): Promise<LoginTicket> {
    this.begun += 1;
    return { qr: `https://wx.example/qr/${this.begun}`, handle: this.begun };
  }

  async pollLogin(): Promise<LoginPoll> {
    const next = this.polls.shift();
    if (next) return next;
    return { kind: "confirmed", secret: { token: this.account.token }, peerId: this.account.peerId, accountId: this.account.accountId };
  }

  async start(secret: ChannelSecret, _peerId: string, handlers: ChannelHandlers): Promise<RunningChannel> {
    if (this.failStart) throw new Error("boom");
    this.started += 1;
    this.lastSecret = secret;
    this.handlers = handlers;
    return {
      send: async (peerId, text) => {
        this.sent.push({ peerId, text });
      },
      stop: async () => {
        this.stopped += 1;
      },
    };
  }

  inbound(partial: Partial<InboundMessage> & { text: string }): void {
    this.handlers!.onMessage({ id: "", senderId: this.account.peerId, createdAt: Date.now(), ...partial });
  }
}

export interface FakeSessionOptions {
  /** 助手回复之前先等多久，用来制造「处理到一半被解绑」。 */
  delayMs?: number;
  failWith?: "send" | "prompt_error";
}

export class FakeSession implements SessionHandle {
  readonly prompts: string[] = [];
  private readonly listeners = new Set<(event: { type?: string; message?: unknown; errorMessage?: unknown }) => void>();

  readonly id: string;
  readonly userId: string;
  private readonly options: FakeSessionOptions;

  constructor(id: string, userId: string, options: FakeSessionOptions) {
    this.id = id;
    this.userId = userId;
    this.options = options;
  }

  onEvent(listener: (event: { type?: string; message?: unknown; errorMessage?: unknown }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: { type?: string; message?: unknown; errorMessage?: unknown }): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  async send(command: { type: "prompt"; message: string }): Promise<unknown> {
    if (this.options.failWith === "send") throw new Error("agent_busy internal detail");
    this.prompts.push(command.message);
    setTimeout(() => {
      // 工具调用和思考不能进微信：只有 text 块会被转发。
      this.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "内部思考" }, { type: "toolCall", name: "erf_search_cases" }] } });
      this.emit({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "工具结果不外发" }] } });
      if (this.options.failWith === "prompt_error") this.emit({ type: "prompt_error", errorMessage: "provider secret detail" });
      else this.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `回复：${command.message}` }] } });
      this.emit({ type: "prompt_done" });
    }, this.options.delayMs ?? 0);
    return null;
  }
}

export class FakeHost implements SessionHost {
  readonly sessions: FakeSession[] = [];
  created = 0;
  options: FakeSessionOptions = {};

  async open(userId: string, sessionId: string): Promise<SessionHandle | null> {
    return this.sessions.find((session) => session.id === sessionId && session.userId === userId) ?? null;
  }

  async create(userId: string): Promise<SessionHandle> {
    this.created += 1;
    const session = new FakeSession(`s_${this.created}`, userId, this.options);
    this.sessions.push(session);
    return session;
  }

  forUser(userId: string): FakeSession[] {
    return this.sessions.filter((session) => session.userId === userId);
  }
}

export async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("until: timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
