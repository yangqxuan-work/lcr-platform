import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { ApiFailure } from "../src/api.ts";
import { qrSvg } from "../src/lib/qr-svg.ts";
import { isWaiting, wechatApi } from "../src/lib/wechat-api.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function mockFetch(status: number, payload: unknown): { url: string; method: string | undefined; body: unknown }[] {
  const calls: { url: string; method: string | undefined; body: unknown }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, body: init?.body });
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

describe("wechatApi（mock fetch）", () => {
  test("状态是 GET，连接和重连是 POST，解绑是 DELETE，都不带请求体", async () => {
    const calls = mockFetch(200, { state: "none" });
    await wechatApi.status();
    await wechatApi.connect();
    await wechatApi.reconnect();
    await wechatApi.unbind();
    assert.deepEqual(calls.map((call) => [call.method, call.url, call.body]), [
      ["GET", "/api/wechat/status", undefined],
      ["POST", "/api/wechat/connect", undefined],
      ["POST", "/api/wechat/reconnect", undefined],
      ["DELETE", "/api/wechat/binding", undefined],
    ]);
  });

  test("返回服务端的状态原样交给页面", async () => {
    mockFetch(200, { state: "waiting_scan", qr: "https://example.test/q" });
    assert.deepEqual(await wechatApi.connect(), { state: "waiting_scan", qr: "https://example.test/q" });
  });

  test("未登录抛 ApiFailure", async () => {
    mockFetch(401, { error: "unauthorized" });
    await assert.rejects(wechatApi.status(), (error: unknown) => error instanceof ApiFailure && error.status === 401);
  });

  test("只有等扫码和已扫码两个状态需要继续轮询", () => {
    assert.equal(isWaiting({ state: "waiting_scan" }), true);
    assert.equal(isWaiting({ state: "scanned" }), true);
    for (const state of ["none", "connected", "failed", "unavailable"] as const) assert.equal(isWaiting({ state }), false, state);
    assert.equal(isWaiting(null), false);
  });
});

describe("qrSvg", () => {
  test("同一段文字总是同一个图；路径只含深色模块；尺寸含静区", () => {
    const a = qrSvg("https://liteapp.weixin.qq.com/q/abc?qrcode=1234567890");
    const b = qrSvg("https://liteapp.weixin.qq.com/q/abc?qrcode=1234567890");
    assert.deepEqual(a, b);
    assert.ok(a.size > 8 + 21 && a.path.startsWith("M"));
    assert.match(a.path, /^(M\d+ \d+h\d+v1h-\d+z)+$/);
    assert.notDeepEqual(a, qrSvg("https://liteapp.weixin.qq.com/q/other"));
  });
});
