import type { AuthErrorCode } from "./index.ts";

// 注册输入校验，前后端共用同一份规则。前端用来提前提示，后端以此为准。

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
export const DISPLAY_NAME_MAX_LENGTH = 40;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateEmail(email: string): AuthErrorCode | null {
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) return "invalid_email";
  return null;
}

/** 管理员没填邮箱域名时，不限制注册邮箱的域名。 */
export const DEFAULT_EMAIL_DOMAINS: readonly string[] = [];

export function effectiveEmailDomains(domains: readonly string[]): string[] {
  return domains.length > 0 ? [...domains] : [...DEFAULT_EMAIL_DOMAINS];
}

/** 邮箱域名必须与允许的域名完全相同（不含子域名），不分大小写。 */
export function emailDomainAllowed(email: string, allowedDomains: readonly string[]): boolean {
  if (effectiveEmailDomains(allowedDomains).length === 0) return true;
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  return effectiveEmailDomains(allowedDomains).some((allowed) => domain === allowed.toLowerCase().replace(/^@/, ""));
}

/** 注册时没填名字，就用邮箱 @ 前面的部分。 */
export function defaultDisplayName(email: string): string {
  const local = email.slice(0, Math.max(email.indexOf("@"), 0)).replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return Array.from(local).slice(0, DISPLAY_NAME_MAX_LENGTH).join("") || "用户";
}

export function validateDisplayName(name: string): AuthErrorCode | null {
  // 不允许控制字符，避免在后台列表和日志里显示异常。
  if (!name || name.length > DISPLAY_NAME_MAX_LENGTH || /[\p{Cc}\p{Cf}]/u.test(name)) return "invalid_display_name";
  return null;
}

// 常见弱密码（长度够 8 位但一猜就中）。只列最常见的，不做复杂度规则。
const COMMON_PASSWORDS = new Set([
  "12345678", "123456789", "1234567890", "11111111", "00000000", "87654321", "123123123",
  "password", "password1", "password123", "passw0rd", "qwertyui", "qwerty123", "qwertyuiop",
  "abcd1234", "abc12345", "iloveyou", "admin123", "welcome1", "lcr12345",
]);

export function validatePassword(password: string, email: string): AuthErrorCode | null {
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) return "weak_password";
  // 只拦最明显的弱密码：全是同一字符、常见弱密码，或和邮箱前缀相同。
  if (/^(.)\1*$/.test(password)) return "weak_password";
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return "weak_password";
  if (password.toLowerCase() === email.slice(0, email.indexOf("@")).toLowerCase()) return "weak_password";
  return null;
}

const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** 管理员填的邮箱域名：去掉前导 @、转小写、去重。有一个不合法就返回 null。 */
export function normalizeEmailDomains(domains: string[]): string[] | null {
  const result: string[] = [];
  for (const raw of domains) {
    const domain = raw.trim().toLowerCase().replace(/^@/, "");
    if (!domain) continue;
    if (domain.length > 253 || !DOMAIN_PATTERN.test(domain)) return null;
    if (!result.includes(domain)) result.push(domain);
  }
  return result;
}
