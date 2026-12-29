import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { IlinkChannel, isAllowedBaseUrl } from "../src/wechat/ilink.ts";
import type { InboundMessage } from "../src/wechat/types.ts";
import { until } from "./wechat-fakes.ts";

interface Recorded {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

type Handler = (request: Recorded) => unknown | Promise<unknown>;

function fakeFetch(handler: Handler): { fetchImpl: typeof fetch; requests: Recorded[] } {
  const requests: Recorded[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const record: Recorded = { url, method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null };
    requests.push(record);
    const result = await handler(record);
    return new Response(JSON.stringify(result ?? {}), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

const noSleep = async () => undefined;

describe("iLink 通道：登录", () => {
  test("取二维码、等待、已扫码、确认；只返回凭据给服务，不带多余字段", async () => {
    const statuses = ["wait", "scaned", "confirmed"];
    const { fetchImpl, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/ilink/bot/get_bot_qrcode") return { qrcode: "QR-TOKEN", qrcode_img_content: "https://liteapp.weixin.qq.com/q/abc" };
      const status = statuses.shift();
      return status === "confirmed"
        ? { status, bot_token: "BOT-TOKEN", ilink_bot_id: "bot-1", ilink_user_id: "user-1", baseurl: "https://ilinkai.weixin.qq.com" }
        : { status };
    });
    const channel = new IlinkChannel({ fetchImpl });
    const ticket = await channel.beginLogin();
    assert.equal(ticket.qr, "https://liteapp.weixin.qq.com/q/abc");
    assert.equal(requests[0]!.url.search, "?bot_type=3");
    assert.deepEqual(await channel.pollLogin(ticket), { kind: "wait" });
    assert.deepEqual(await channel.pollLogin(ticket), { kind: "scanned" });
    const confirmed = await channel.pollLogin(ticket);
    assert.deepEqual(confirmed, { kind: "confirmed", secret: { token: "BOT-TOKEN", baseUrl: "https://ilinkai.weixin.qq.com" }, peerId: "user-1", accountId: "bot-1" });
    assert.equal(requests[1]!.url.searchParams.get("qrcode"), "QR-TOKEN");
    assert.equal(requests[1]!.headers["iLink-App-ClientVersion"], "1");
  });

  test("确认响应里的地址不在 weixin.qq.com 下就拒绝，token 不会发到别处", async () => {
    for (const evil of ["https://evil.example.com", "http://ilinkai.weixin.qq.com", "https://weixin.qq.com.evil.com", "https://user:pw@ilinkai.weixin.qq.com"]) {
      const { fetchImpl } = fakeFetch((request) => (request.url.pathname.includes("get_bot_qrcode") ? { qrcode: "Q", qrcode_img_content: "u" } : { status: "confirmed", bot_token: "T", ilink_bot_id: "b", ilink_user_id: "u", baseurl: evil }));
      const channel = new IlinkChannel({ fetchImpl });
      await assert.rejects(channel.pollLogin(await channel.beginLogin()), () => true, evil);
    }
    assert.equal(isAllowedBaseUrl("https://ilinkai.weixin.qq.com"), true);
    assert.equal(isAllowedBaseUrl("https://weixin.qq.com"), true);
    assert.equal(isAllowedBaseUrl("https://notweixin.qq.com"), false);
  });

  test("重定向主机同样要在白名单里", async () => {
    const polls: string[] = [];
    const { fetchImpl } = fakeFetch((request) => {
      if (request.url.pathname.includes("get_bot_qrcode")) return { qrcode: "Q", qrcode_img_content: "u" };
      polls.push(request.url.host);
      return polls.length === 1 ? { status: "scaned_but_redirect", redirect_host: "evil.example.com" } : { status: "wait" };
    });
    const channel = new IlinkChannel({ fetchImpl });
    const ticket = await channel.beginLogin();
    await channel.pollLogin(ticket);
    await channel.pollLogin(ticket);
    assert.deepEqual(polls, ["ilinkai.weixin.qq.com", "ilinkai.weixin.qq.com"]);
  });
});

describe("iLink 通道：收发文字", () => {
  const secret = { token: "BOT-TOKEN", baseUrl: "https://ilinkai.weixin.qq.com" };

  function messages(): Record<string, unknown>[] {
    const base = { message_type: 1, create_time_ms: 1_700_000_000_000 };
    return [
      { ...base, message_id: "1", from_user_id: "user-1", context_token: "CTX-1", item_list: [{ type: 1, text_item: { text: " 你好 " } }] },
      { ...base, message_id: "2", from_user_id: "stranger", context_token: "CTX-X", item_list: [{ type: 1, text_item: { text: "陌生人" } }] },
      { ...base, message_id: "3", from_user_id: "user-1", item_list: [{ type: 3, voice_item: { text: "语音转文字内容" } }] },
      { ...base, message_id: "4", from_user_id: "user-1", item_list: [{ type: 2, image_item: { media: { full_url: "https://evil.example.com/x.png" } } }] },
      { ...base, message_id: "5", from_user_id: "user-1", message_type: 2, item_list: [{ type: 1, text_item: { text: "机器人自己发的" } }] },
    ];
  }

  test("只收绑定用户的文字和语音转写；图片和别人的消息丢弃；发送带上下文令牌和授权头", async () => {
    let served = false;
    const { fetchImpl, requests } = fakeFetch(async (request) => {
      if (request.url.pathname === "/ilink/bot/getupdates") {
        if (!served) {
          served = true;
          return { ret: 0, get_updates_buf: "CUR-1", msgs: messages() };
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { ret: 0, get_updates_buf: "CUR-1", msgs: [] };
      }
      return { ret: 0 };
    });
    const got: InboundMessage[] = [];
    const channel = new IlinkChannel({ fetchImpl, sleep: noSleep });
    const running = await channel.start(secret, "user-1", { onMessage: (message) => got.push(message), onClosed: () => undefined });
    await until(() => got.length === 2);
    assert.deepEqual(got.map((item) => [item.id, item.senderId, item.text]), [["1", "user-1", "你好"], ["3", "user-1", "语音转文字内容"]]);

    await running.send("user-1", "回复内容");
    const send = requests.filter((request) => request.url.pathname === "/ilink/bot/sendmessage").at(-1)!;
    assert.equal(send.headers.Authorization, "Bearer BOT-TOKEN");
    assert.equal(send.headers.AuthorizationType, "ilink_bot_token");
    const msg = send.body!.msg as Record<string, unknown>;
    assert.equal(msg.to_user_id, "user-1");
    assert.equal(msg.context_token, "CTX-1");
    assert.deepEqual(msg.item_list, [{ type: 1, text_item: { text: "回复内容" } }]);
    await assert.rejects(running.send("stranger", "不该发"), /only the bound user/);

    await running.stop();
    assert.ok(requests.some((request) => request.url.pathname === "/ilink/bot/msg/notifystop"));
  });

  test("发送被拒（ret=-2）时去掉上下文令牌重试一次", async () => {
    const sends: (string | undefined)[] = [];
    const { fetchImpl } = fakeFetch(async (request) => {
      if (request.url.pathname === "/ilink/bot/getupdates") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { ret: 0, msgs: [{ message_type: 1, message_id: "1", from_user_id: "user-1", context_token: "CTX", create_time_ms: 1, item_list: [{ type: 1, text_item: { text: "hi" } }] }] };
      }
      if (request.url.pathname === "/ilink/bot/sendmessage") {
        const token = (request.body!.msg as Record<string, unknown>).context_token as string | undefined;
        sends.push(token);
        return token ? { ret: -2, errmsg: "no" } : { ret: 0 };
      }
      return { ret: 0 };
    });
    const got: InboundMessage[] = [];
    const running = await new IlinkChannel({ fetchImpl, sleep: noSleep }).start(secret, "user-1", { onMessage: (message) => got.push(message), onClosed: () => undefined });
    await until(() => got.length === 1);
    await running.send("user-1", "x");
    assert.deepEqual(sends, ["CTX", undefined]);
    await running.stop();
  });

  test("会话失效（-14）通知登录失效；连续网络错误通知断开", async () => {
    const closed: string[] = [];
    const expired = fakeFetch((request) => (request.url.pathname === "/ilink/bot/getupdates" ? { ret: -14, errmsg: "expired" } : { ret: 0 }));
    await new IlinkChannel({ fetchImpl: expired.fetchImpl, sleep: noSleep }).start(secret, "user-1", { onMessage: () => undefined, onClosed: (reason) => closed.push(reason) });
    await until(() => closed.length === 1);
    assert.deepEqual(closed, ["login_expired"]);

    const failing = (async () => {
      throw new TypeError("network down");
    }) as typeof fetch;
    const reasons: string[] = [];
    const channel = new IlinkChannel({ fetchImpl: failing, sleep: noSleep });
    await channel.start(secret, "user-1", { onMessage: () => undefined, onClosed: (reason) => reasons.push(reason) });
    await until(() => reasons.length === 1);
    assert.deepEqual(reasons, ["network"]);
  });

  test("保存的凭据里地址被篡改成别的域名时拒绝启动", async () => {
    const { fetchImpl, requests } = fakeFetch(() => ({ ret: 0 }));
    const channel = new IlinkChannel({ fetchImpl });
    await assert.rejects(channel.start({ token: "T", baseUrl: "https://evil.example.com" }, "user-1", { onMessage: () => undefined, onClosed: () => undefined }), /bad secret/);
    assert.equal(requests.length, 0);
  });
});
