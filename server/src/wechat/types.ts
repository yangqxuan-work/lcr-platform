// 微信通道的抽象：服务和路由只认这组接口，不关心背后是哪家实现。
// 凭据（token、微信账号标识）只在 ChannelSecret 里流动，由 store.ts 存进受控文件，
// 绝不进数据库、日志、接口响应和提示词。

/** 通道自己决定里面放什么；服务只负责原样保存和还给通道。 */
export type ChannelSecret = Record<string, string>;

export interface LoginTicket {
  /** 要编码成二维码的文本。 */
  qr: string;
  /** 通道自己的轮询句柄，服务不看里面。 */
  handle: unknown;
}

export type LoginPoll =
  | { kind: "wait" }
  | { kind: "scanned" }
  | { kind: "expired" }
  | { kind: "confirmed"; secret: ChannelSecret; peerId: string; accountId: string };

export interface InboundMessage {
  /** 通道给的消息编号，用来去重；没有就给空串。 */
  id: string;
  /** 发消息的微信用户。通道必须只放行扫码绑定的那一个。 */
  senderId: string;
  text: string;
  /** 毫秒时间戳。 */
  createdAt: number;
}

export type CloseReason = "login_expired" | "network" | "stopped";

export interface RunningChannel {
  /** 只发给 peerId（绑定的微信用户）。 */
  send(peerId: string, text: string): Promise<void>;
  stop(): Promise<void>;
}

export interface ChannelHandlers {
  onMessage(message: InboundMessage): void;
  /** 通道自己断开时调用；服务据此把状态标成失败。 */
  onClosed(reason: CloseReason): void;
}

export interface WechatChannel {
  /** null 表示可用；否则是给用户看的原因。 */
  unavailableReason(): string | null;
  beginLogin(): Promise<LoginTicket>;
  pollLogin(ticket: LoginTicket): Promise<LoginPoll>;
  start(secret: ChannelSecret, peerId: string, handlers: ChannelHandlers): Promise<RunningChannel>;
}

export class NotAvailableChannel implements WechatChannel {
  private readonly reason: string;

  constructor(reason: string) {
    this.reason = reason;
  }
  unavailableReason(): string {
    return this.reason;
  }
  async beginLogin(): Promise<LoginTicket> {
    throw new Error(this.reason);
  }
  async pollLogin(): Promise<LoginPoll> {
    throw new Error(this.reason);
  }
  async start(): Promise<RunningChannel> {
    throw new Error(this.reason);
  }
}

/** 用户的 LCR 会话：和网页对话同一条路径，不另开后门。 */
export interface SessionHandle {
  readonly id: string;
  send(command: { type: "prompt"; message: string }): Promise<unknown>;
  onEvent(listener: (event: { type?: string; message?: unknown; errorMessage?: unknown }) => void): () => void;
}

export interface SessionHost {
  open(userId: string, sessionId: string): Promise<SessionHandle | null>;
  create(userId: string): Promise<SessionHandle>;
}
