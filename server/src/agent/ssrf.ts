import dns from "node:dns/promises";
import net from "node:net";

// 用户自配模型服务地址的 SSRF 防护（ADR D14 更新）：
// 只允许 https，拒绝明显指向本机/内网的主机名和 IP。保存自定义服务时和用候选 Key 试调前
// 各检查一次，减少保存后 DNS 被改指向内网的窗口。
//
// 诚实的说明：检查之后 Pi 自己的 HTTP 客户端在发请求时还会再解析一次 DNS、
// 可能跟随重定向，我们控制不了那一次解析。所以这里能挡住"故意填内网地址"，
// 挡不住精心的 DNS rebinding 攻击；对二三十名销售的内网系统足够，如要彻底解决需要出网代理。

/** 地址不安全（可能指向内网）时抛出的错误，message 是给用户看的中文说明。 */
export class UnsafeUrlError extends Error {}

/** 默认：用系统解析器查出全部 A 和 AAAA 记录（含 /etc/hosts 映射）。 */
export type HostResolver = (hostname: string) => Promise<string[]>;

export const defaultResolver: HostResolver = async (hostname) => {
  const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  return addresses.map((entry) => entry.address);
};

// ---- IPv4 判定：转成无符号 32 位整数再比网段。 ----

function v4(ip: string): number {
  const parts = ip.split(".");
  if (parts.length !== 4) return NaN;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return NaN;
    const octet = Number(part);
    if (octet > 255) return NaN;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

/** 需要挡掉的 IPv4 网段（含起止，闭区间）。 */
const V4_BLOCKED: [number, number][] = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8 本网络
  [0x0a000000, 0x0affffff], // 10.0.0.0/8 私有
  [0x64400000, 0x647fffff], // 100.64.0.0/10 CGNAT
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8 回环
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 链路本地（含云元数据 169.254.169.254）
  [0xac100000, 0xac1fffff], // 172.16.0.0/12 私有
  [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 私有
  [0xc6120000, 0xc613ffff], // 198.18.0.0/15 基准测试（保留）
  [0xe0000000, 0xffffffff], // 224.0.0.0/3 组播 + 保留（含 255.255.255.255）
];

function isBlockedV4Value(value: number): boolean {
  return V4_BLOCKED.some(([start, end]) => value >= start && value <= end);
}

export function isBlockedIpv4(ip: string): boolean {
  const value = v4(ip);
  if (Number.isNaN(value)) return true; // 解析不了按不通过处理，宁可拒绝
  return isBlockedV4Value(value);
}

// ---- IPv6 判定：解析成 128 位整数，和 v4 同思路。 ----

function v6(ip: string): bigint | null {
  const address = ip.split("%")[0]; // 去掉 % 接口名
  if (!address.includes(":")) return null;
  // 内嵌 v4 的最后一段（::a.b.c.d、::ffff:a.b.c.d、64:ff9b::a.b.c.d）
  let head = address;
  let tailParts: string[] = [];
  const lastColon = address.lastIndexOf(":");
  const lastSegment = address.slice(lastColon + 1);
  if (lastSegment.includes(".")) {
    const value = v4(lastSegment);
    if (Number.isNaN(value)) return null;
    tailParts = [value.toString(16)];
    head = address.slice(0, lastColon);
  }
  const [left, ...rest] = head.split("::");
  if (rest.length > 1) return null;
  const leftParts = left ? left.split(":") : [];
  const rightParts = rest[0] ? [...rest[0].split(":"), ...tailParts] : tailParts;
  for (const part of [...leftParts, ...rightParts]) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
  }
  const leftValue = leftParts.map((part) => BigInt(parseInt(part, 16)));
  const rightValue = rightParts.map((part) => BigInt(parseInt(part, 16)));
  let value = 0n;
  if (address.includes("::")) {
    if (leftValue.length + rightValue.length > 7) return null;
    const missing = 8 - leftValue.length - rightValue.length;
    for (const group of [...leftValue, ...Array(missing).fill(0n), ...rightValue]) value = (value << 16n) | group;
    return value;
  }
  if (leftValue.length + rightValue.length !== 8) return null;
  for (const group of [...leftValue, ...rightValue]) value = (value << 16n) | group;
  return value;
}

export function isBlockedIpv6(ip: string): boolean {
  const value = v6(ip);
  if (value === null) return true;
  if (value === 0n) return true; // ::
  if (value === 1n) return true; // ::1 回环
  const low32 = Number(value & 0xffffffffn);
  // 内嵌 v4 的形态再按 v4 规则查一遍
  if ((value >> 96n) === 0x64ff9bn) return isBlockedV4Value(low32); // 64:ff9b::/96 NAT64
  if ((value >> 96n) === 0n && low32 !== 0) return isBlockedV4Value(low32); // ::a.b.c.d、::ffff:a.b.c.d
  if ((value >> 112n) === 0x2002n) return isBlockedV4Value(Number((value >> 16n) & 0xffffffffn)); // 2002::/16 6to4
  if (((value >> 112n) & 0xfe00n) === 0xfc00n) return true; // fc00::/7 ULA
  if (((value >> 112n) & 0xffc0n) === 0xfe80n) return true; // fe80::/10 链路本地
  if ((value >> 120n) === 0xffn) return true; // ff00::/8 组播
  if ((value >> 96n) === 0x20010db8n) return true; // 2001:db8::/32 文档
  if ((value >> 96n) === 0x20010000n) return true; // 2001::/32 Teredo
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version === 6) return isBlockedIpv6(ip);
  return true;
}

const BLOCKED_HOST_NAMES = new Set(["localhost"]);
const BLOCKED_HOST_SUFFIXES = [".local", ".internal", ".localdomain"];

/** 主机名（已去过端口）是否安全：本机/内网/无法解析的都拒绝。 */
export async function assertSafeHostname(hostname: string, resolve: HostResolver = defaultResolver): Promise<void> {
  const lower = hostname.replace(/\.$/, "").toLowerCase();
  if (BLOCKED_HOST_NAMES.has(lower)) throw new UnsafeUrlError("不能使用 localhost 这类本机地址");
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
    throw new UnsafeUrlError("不能使用内网域名（.local / .internal / .localdomain）");
  }
  if (net.isIP(lower)) {
    if (isBlockedIp(lower)) throw new UnsafeUrlError("这个地址指向本机或内网，不能使用");
    return;
  }
  let addresses: string[];
  try {
    addresses = await resolve(lower);
  } catch {
    throw new UnsafeUrlError("这个域名解析不到，请检查地址");
  }
  if (addresses.length === 0) throw new UnsafeUrlError("这个域名解析不到，请检查地址");
  for (const address of addresses) {
    if (isBlockedIp(address)) throw new UnsafeUrlError("这个域名解析到本机或内网地址，不能使用");
  }
}

/**
 * 校验自定义服务的 baseUrl：必须是 https、不能带用户名密码、主机名不能指向内网。
 * 返回域名，供调用方记录。
 */
export async function assertSafeBaseUrl(raw: string, resolve?: HostResolver): Promise<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError("地址格式不对，请完整填写 https:// 开头的地址");
  }
  if (url.protocol !== "https:") throw new UnsafeUrlError("地址必须是 https:// 开头");
  if (url.username || url.password) throw new UnsafeUrlError("地址里不能带账号密码");
  if (url.hostname.length === 0) throw new UnsafeUrlError("地址里要包含域名或 IP");
  await assertSafeHostname(url.hostname, resolve);
  return url.hostname;
}