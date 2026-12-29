import { test } from "node:test";
import assert from "node:assert/strict";
import { assertPublicHttpsUrl, checkHostname, isBlockedIp, parseIPv6, readCappedText, UnsafeUrlError } from "../src/agent/url-guard.ts";

const publicLookup = async (): Promise<{ address: string; family: number }[]> => [{ address: "8.8.8.8", family: 4 }];
const hostLookup = (addresses: string[]) => async (): Promise<{ address: string; family: number }[]> =>
  addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

test("https 的公开地址通过并规范化", async () => {
  assert.equal(await assertPublicHttpsUrl("https://api.example.com/v1/", { lookup: publicLookup }), "https://api.example.com/v1");
  assert.equal(await assertPublicHttpsUrl("https://api.example.com", { lookup: publicLookup }), "https://api.example.com");
  assert.equal(await assertPublicHttpsUrl("https://api.example.com/v1?x=1#h", { lookup: publicLookup }), "https://api.example.com/v1");
  assert.equal(await assertPublicHttpsUrl("https://8.8.8.8", { lookup: publicLookup }), "https://8.8.8.8");
  assert.equal(await assertPublicHttpsUrl("https://[2606:4700:4700::1111]", { lookup: publicLookup }), "https://[2606:4700:4700::1111]");
});

test("拒绝 http、坏地址、账号密码、端口", async () => {
  await assert.rejects(assertPublicHttpsUrl("http://api.example.com", { lookup: publicLookup }), UnsafeUrlError);
  await assert.rejects(assertPublicHttpsUrl("not a url", { lookup: publicLookup }), UnsafeUrlError);
  await assert.rejects(assertPublicHttpsUrl("ftp://api.example.com", { lookup: publicLookup }), UnsafeUrlError);
  await assert.rejects(assertPublicHttpsUrl("https://user:pass@api.example.com", { lookup: publicLookup }), UnsafeUrlError);
  await assert.rejects(assertPublicHttpsUrl("https://user@api.example.com", { lookup: publicLookup }), UnsafeUrlError);
  await assert.rejects(assertPublicHttpsUrl("https://api.example.com:8443", { lookup: publicLookup }), UnsafeUrlError);
});

test("拒绝本机、*.local、*.internal 域名", async () => {
  for (const host of ["localhost", "foo.localhost", "foo.local", "foo.internal", "foo.bar.local"]) {
    await assert.rejects(checkHostname(host, publicLookup), UnsafeUrlError, host);
  }
});

test("拒绝各种写法的本机/内网 IP", async () => {
  // 这些地址由 WHATWG URL 规范化成 127.0.0.1 等，直接检查解析结果。
  assert.equal(isBlockedIp("127.0.0.1"), true);
  assert.equal(isBlockedIp("127.1"), true);
  assert.equal(isBlockedIp("2130706433"), true);
  assert.equal(isBlockedIp("0x7f000001"), true);
  assert.equal(isBlockedIp("0177.0.0.1"), true);
  assert.equal(isBlockedIp("127.0.0.1."), true);
  for (const ip of ["10.1.2.3", "100.64.0.1", "100.127.255.255", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "198.19.255.255", "192.0.2.1", "192.0.0.1", "192.88.99.1", "198.51.100.7", "203.0.113.9", "224.0.0.1", "240.0.0.1", "255.255.255.255", "0.0.0.0"]) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "104.18.0.1", "100.63.255.255", "169.253.255.255", "172.15.255.255", "172.32.0.1", "192.0.1.1", "192.0.3.1"]) {
    assert.equal(isBlockedIp(ip), false, ip);
  }
});

test("拒绝本机/特殊用途的 IPv6，放行公网地址", async () => {
  for (const ip of ["::1", "::", "::7f00:1", "::127.0.0.1", "::ffff:7f00:1", "::ffff:127.0.0.1", "fe80::1", "fc00::1", "fd12:3456::1", "2001:db8::1", "2002:7f00:1::1", "2001::1", "64:ff9b::7f00:1", "ff02::1", "100::1"]) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  for (const ip of ["2606:4700:4700::1111", "2a00:1450:4001:818::200e", "::1:0:0"]) {
    assert.equal(isBlockedIp(ip), false, ip);
  }
  // ::2 属于已废弃的 IPv4 兼容段（::/96，表示 0.0.0.2），按有风险处理
  assert.equal(isBlockedIp("::2"), true);
});

test("parseIPv6 边界", () => {
  assert.deepEqual(parseIPv6("1:2:3:4:5:6:7:8"), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(parseIPv6("::7f00:1"), [0, 0, 0, 0, 0, 0, 0x7f00, 1]);
  assert.deepEqual(parseIPv6("1:2:3:4:5:6:127.0.0.1"), [1, 2, 3, 4, 5, 6, 0x7f00, 1]);
  assert.deepEqual(parseIPv6("::"), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(parseIPv6("1:2:3:4:5:6:7:8:9"), undefined);
  assert.equal(parseIPv6(":::"), undefined);
  assert.equal(parseIPv6("zz::1"), undefined);
  assert.equal(parseIPv6("1:2:3:4:5:6:7:8:1.2.3.4"), undefined);
});

test("域名解析到内网地址就拒绝，解析失败也拒绝", async () => {
  await assert.rejects(checkHostname("api.example.com", hostLookup(["127.0.0.1"])), UnsafeUrlError);
  await assert.rejects(checkHostname("api.example.com", hostLookup(["10.0.0.1", "8.8.8.8"])), UnsafeUrlError);
  await assert.rejects(checkHostname("api.example.com", hostLookup(["::1"])), UnsafeUrlError);
  await assert.rejects(checkHostname("api.example.com", async () => []), UnsafeUrlError);
  await assert.rejects(checkHostname("api.example.com", async () => {
    throw new Error("nxdomain");
  }), UnsafeUrlError);
  // 全部公网就通过
  await checkHostname("api.example.com", hostLookup(["8.8.8.8", "2606:4700:4700::1111"]));
  // 纯数字主机名按 IP 处理
  await assert.rejects(checkHostname("2130706433", publicLookup), UnsafeUrlError);
});

test("readCappedText 最多读指定长度", async () => {
  const make = (text: string) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  }));
  assert.equal(await readCappedText(make("hello world"), 5), "hello");
  assert.equal(await readCappedText(make("hi"), 100), "hi");
  assert.equal(await readCappedText(make(""), 100), "");
});