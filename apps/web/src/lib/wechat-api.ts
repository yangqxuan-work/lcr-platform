import type { WechatStatus } from "@lcr/shared";
import { call } from "../api.ts";

// 设置页「微信连接」的接口封装（/api/wechat/*）。

export const wechatApi = {
  status: () => call<WechatStatus>("GET", "/api/wechat/status"),
  connect: () => call<WechatStatus>("POST", "/api/wechat/connect"),
  reconnect: () => call<WechatStatus>("POST", "/api/wechat/reconnect"),
  unbind: () => call<WechatStatus>("DELETE", "/api/wechat/binding"),
};

/** 这些状态下服务端还在等扫码或等确认，页面需要继续轮询。 */
export function isWaiting(status: WechatStatus | null): boolean {
  return status?.state === "waiting_scan" || status?.state === "scanned";
}

export const WECHAT_POLL_MS = 2_000;
