import dns from "node:dns";
import net from "node:net";

// 用户自配模型服务地址的防护（ADR D14）：只允许 https，禁止指向本机、内网和特殊用途地址。
// 单独一个模块，方便测试时注入解析器；真正的请求还要再过一遍 guardedFetch。
// 说明：DNS 解析和连接之间仍有被改解析的窗口（DNS rebinding，无法彻底消除），
// 这里尽量压缩：保存、测试、构建运行时各查一次，请求时再查一次。

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

export type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

const defaultLookup: LookupFn = async (hostname) => await dns.promises.lookup(hostname, { all: true });

export const PROBE_TIMEOUT_MS = 15_000;

// ---- IPv4：转成 32 位整数后按网段判断。包含回环、私有、链路本地（含云元数据 169.254.169.254）、
// CGNAT、测试网段、组播和保留段。WHATWG URL 已经会把十进制/十六进制/八进制/省略写法的 IP
// 转成点分形式（例如 2130706433、0x7f000001、0177.0.0.1、127.1 都变成 127.0.0.1），所以只管这一种写法。
// 单位是网段的 [start, end] 闭区间。

const BLOCKED_IPV4: [number, number][] = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8 本网
  [0x0a000000, 0x0affffff], // 10.0.0.0/8 私有
  [0x64400000, 0x647fffff], // 100.64.0.0/10 CGNAT
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8 回环
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 链路本地，含云元数据 169.254.169.254
  [0xac100000, 0xac1fffff], // 172.16.0.0/12 私有
  [0xc0000000, 0xc00000ff], // 192.0.0.0/24 IETF 协议保留
  [0xc0000200, 0xc00002ff], // 192.0.2.0/24 TEST-NET-1
  [0xc0586300, 0xc05863ff], // 192.88.99.0/24 6to4 中继
  [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 私有
  [0xc6120000, 0xc613ffff], // 198.18.0.0/15 基准测试
  [0xc6336400, 0xc63364ff], // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 0xcb0071ff], // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 0xefffffff], // 224.0.0.0/4 组播
  [0xf0000000, 0xffffffff], // 240.0.0.0/4 保留（含广播）
];

function parseIPv4(ip: string): number | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (n > 255) return undefined;
    value = value * 256 + n;
  }
  return value;
}

function ipv4Blocked(ip: string): boolean {
  const value = parseIPv4(ip);
  if (value === undefined) return true; // 解析不了的按有风险处理
  return BLOCKED_IPV4.some(([start, end]) => value >= start && value <= end);
}

// ---- IPv6：解析成 8 组 16 位，再按前缀判断。
// 覆盖：::/128、::1/128、::/96（IPv4 兼容）、::ffff:0:0/96（IPv4 映射）、
// 64:ff9b::/96 与 64:ff9b:1::/48（NAT64）、100::/64（丢弃）、2001::/32（Teredo 等特殊用途）、
// 2001:db8::/32（文档）、2002::/16（6to4）、fc00::/7（唯一本地）、fe80::/10（链路本地）、ff00::/8（组播）。
// 小写十六进制写成 ([...], 位数) 前缀。URL 解析器会把 [::ffff:127.0.0.1] 转成 [::ffff:7f00:1] 这类十六进制形式。

const BLOCKED_IPV6: [number[], number][] = [
  [[0, 0, 0, 0, 0, 0, 0, 0], 128], // ::
  [[0, 0, 0, 0, 0, 0, 0, 1], 128], // ::1 回环
  [[0, 0, 0, 0, 0, 0, 0, 0], 96], // ::/96 IPv4 兼容
  [[0, 0, 0, 0, 0, 0xffff, 0, 0], 96], // ::ffff:0:0/96 IPv4 映射
  [[0x64, 0xff9b, 0, 0, 0, 0, 0, 0], 96], // 64:ff9b::/96 NAT64
  [[0x64, 0xff9b, 1, 0, 0, 0, 0, 0], 48], // 64:ff9b:1::/48 NAT64 本地用
  [[0x100, 0, 0, 0, 0, 0, 0, 0], 64], // 100::/64 丢弃
  [[0x2001, 0, 0, 0, 0, 0, 0, 0], 32], // 2001::/32 Teredo 等特殊用途
  [[0x2001, 0xdb8, 0, 0, 0, 0, 0, 0], 32], // 2001:db8::/32 文档
  [[0x2002, 0, 0, 0, 0, 0, 0, 0], 16], // 2002::/16 6to4
  [[0xfc00, 0, 0, 0, 0, 0, 0, 0], 7], // fc00::/7 唯一本地
  [[0xfe80, 0, 0, 0, 0, 0, 0, 0], 10], // fe80::/10 链路本地
  [[0xff00, 0, 0, 0, 0, 0, 0, 0], 8], // ff00::/8 组播
];

/** 解析 IPv6 到 8 组 16 位；支持 :: 压缩和末尾的 IPv4 点分写法（::7f00:1、::127.0.0.1、::ffff:1.2.3.4）。 */
export function parseIPv6(ip: string): number[] | undefined {
  let host = ip;
  let v4Tail: number | undefined;
  if (host.includes(".")) {
    const idx = host.lastIndexOf(":");
    if (idx === -1) return undefined;
    const v4 = parseIPv4(host.slice(idx + 1));
    if (v4 === undefined) return undefined;
    v4Tail = v4;
    host = host.slice(0, idx);
  }
  const halves = host.split("::");
  if (halves.length > 2) return undefined;

  const partOf = (part: string): number | undefined => {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return undefined;
    return parseInt(part, 16);
  };

  const head = halves[0] ? halves[0].split(":") : [];
  const tail6 = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const headGroups: number[] = [];
  for (const part of head) {
    const value = partOf(part);
    if (value === undefined) return undefined;
    headGroups.push(value);
  }
  const tailGroups: number[] = [];
  for (const part of tail6) {
    const value = partOf(part);
    if (value === undefined) return undefined;
    tailGroups.push(value);
  }
  const total = headGroups.length + tailGroups.length + (v4Tail === undefined ? 0 : 2);
  if (total > 8) return undefined;
  const zeros = 8 - total;
  const groups = [...headGroups, ...new Array(zeros).fill(0), ...tailGroups];
  if (v4Tail !== undefined) groups.push((v4Tail >>> 16) & 0xffff, v4Tail & 0xffff);
  return groups;
}

function toBigInt16(groups: number[]): bigint {
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  return value;
}

function ipv6Blocked(ip: string): boolean {
  const groups = parseIPv6(ip);
  if (groups === undefined) return true; // 解析不了的按有风险处理
  const value = toBigInt16(groups);
  for (const [prefix, bits] of BLOCKED_IPV6) {
    const shift = 128 - bits;
    if (value >> BigInt(shift) === toBigInt16(prefix) >> BigInt(shift)) return true;
  }
  return false;
}

/** 用和 fetch 同一个解析器把各种写法的 IP 规整成点分/冒号形式（2130706433、0x7f000001、127.1 等）。 */
function normalizeIpLiteral(ip: string): string {
  try {
    const hostname = new URL(`http://${ip}`).hostname;
    return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  } catch {
    return ip;
  }
}

export function isBlockedIp(ip: string): boolean {
  const normalized = normalizeIpLiteral(ip);
  const family = net.isIP(normalized);
  if (family === 4) return ipv4Blocked(normalized);
  if (family === 6) return ipv6Blocked(normalized);
  return false;
}

function hostOf(url: URL): string {
  // WHATWG URL 的 hostname 对 IPv6 带方括号，先去掉再判断。
  const hostname = url.hostname;
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

/** 校验通过后返回规范化地址（不带结尾斜杠），用于拼接接口路径。 */
export async function assertPublicHttpsUrl(raw: string, options: { lookup?: LookupFn } = {}): Promise<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError("地址格式不对，请填完整的 https:// 地址");
  }
  if (url.protocol !== "https:") throw new UnsafeUrlError("地址必须以 https:// 开头");
  if (url.username || url.password) throw new UnsafeUrlError("地址里不能带账号密码");
  if (url.port) throw new UnsafeUrlError("地址里不要带端口号");
  await checkHostname(hostOf(url), options.lookup ?? defaultLookup);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** 校验一个主机名（可以是 IP 或域名）：本机、内网、特殊用途的一律拒绝；域名再看解析结果。 */
export async function checkHostname(hostname: string, lookup: LookupFn = defaultLookup): Promise<void> {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host.length > 253) throw new UnsafeUrlError("地址里的域名不对");
  if (/^\d+$/.test(host)) throw new UnsafeUrlError("这个地址（纯数字 IP）不能访问");
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new UnsafeUrlError("这个地址指向本机或内网，不能访问");
    return;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new UnsafeUrlError("这个域名指向本机或内网，不能访问");
  }
  let results: { address: string; family: number }[];
  try {
    results = await lookup(host);
  } catch {
    throw new UnsafeUrlError("域名解析不到地址，请检查拼写");
  }
  if (results.length === 0) throw new UnsafeUrlError("域名解析不到地址，请检查拼写");
  for (const result of results) {
    if (net.isIP(result.address) && isBlockedIp(result.address)) {
      throw new UnsafeUrlError("这个域名解析到了本机或内网地址，不能访问");
    }
  }
}

/** 只做同步部分校验（域名、端口、协议），请求级用（guardedFetch 里再查一次）。 */
export async function guardedFetch(
  input: URL | string,
  init: RequestInit = {},
  options: { timeoutMs?: number; lookup?: LookupFn } = {},
): Promise<Response> {
  const url = input instanceof URL ? input : new URL(input);
  await checkHostname(hostOf(url), options.lookup ?? defaultLookup);
  return fetch(url, {
    ...init,
    redirect: "error",
    signal: init.signal ?? AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS),
  });
}

/** 读响应体，最多读 limit 个字符就停（防止对方回传巨大的响应撑爆内存）。 */
export async function readCappedText(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length >= limit) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // 连接已经关了
    }
  }
  return text.slice(0, limit);
}