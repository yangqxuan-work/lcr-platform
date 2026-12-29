import { isIP } from "node:net";
import type { IncomingHttpHeaders } from "node:http";

// 防 CSRF 和 DNS 重绑定。思路沿用 pi-web 的 lib/request-security.ts：
// 1. Host 只接受本机名、IP 字面量和运维配置的主机名；
// 2. 写请求的 Origin 必须和 Host 同源。
// 我们的后端直接监听，不在代理后面，所以不处理 x-forwarded-* 改写。

function normalizeHostname(value: string): string {
  const unbracketed = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  return unbracketed.toLowerCase().replace(/\.$/, "");
}

/** 从 Host 头取主机名；带用户名、路径等异常写法一律视为无效。 */
export function hostnameFromAuthority(value: string | undefined): string | null {
  if (!value || /[\s/@\\]/.test(value)) return null;
  try {
    const parsed = new URL(`http://${value}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    return normalizeHostname(parsed.hostname);
  } catch {
    return null;
  }
}

export function isHostAllowed(host: string | undefined, allowedHostnames: string[]): boolean {
  const hostname = hostnameFromAuthority(host);
  if (!hostname) return false;
  if (hostname === "localhost" || hostname.endsWith(".localhost") || isIP(hostname)) return true;
  return allowedHostnames.some((allowed) => normalizeHostname(allowed) === hostname);
}

/** 写请求必须带 Origin，且与 Host 同源（协议看本服务是否启用了 HTTPS）。 */
export function isSameOriginWrite(origin: string | undefined, host: string | undefined, secure: boolean): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).origin === new URL(`${secure ? "https" : "http"}://${host}`).origin;
  } catch {
    return false;
  }
}

/**
 * /mcp 只认 Key、不读 Cookie，LCR 这类外部程序的 POST 不带 Origin，同源检查对它没有意义。
 * 只放行同时满足的请求：POST /mcp、带 Bearer 或 X-API-Key、没有 Origin、没有 Cookie。
 * 浏览器发的跨站 POST 一定带 Origin，带自定义认证头还要先预检，所以这些请求仍走同源检查。
 */
export function isKeyedMcpWrite(request: { method: string; url: string; headers: IncomingHttpHeaders }): boolean {
  if (request.method !== "POST" || request.url.split("?")[0] !== "/mcp") return false;
  const { headers } = request;
  if (headers.origin !== undefined || headers.cookie !== undefined) return false;
  const bearer = typeof headers.authorization === "string" && /^Bearer\s+\S+\s*$/i.test(headers.authorization);
  const apiKey = typeof headers["x-api-key"] === "string" && headers["x-api-key"].trim() !== "";
  return bearer || apiKey;
}

