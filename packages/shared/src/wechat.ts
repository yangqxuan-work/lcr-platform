// 微信连接：设置页和 /api/wechat/* 之间的类型。凭据、token、微信账号标识都不在这里。

/** none=还没连接；waiting_scan / scanned=等扫码 / 已扫码待确认；connected；failed=连接失败可重连；unavailable=这台服务没有启用微信通道。 */
export type WechatState = "none" | "waiting_scan" | "scanned" | "connected" | "failed" | "unavailable";

export interface WechatStatus {
  state: WechatState;
  /** 用户能看懂的原因或提示（不可用、失败时一定有）。 */
  message?: string;
  /** 要编码成二维码的文本，只在 waiting_scan / scanned 时出现。 */
  qr?: string;
  /** 连接成功的时间（毫秒）。 */
  connected_at?: number;
}
