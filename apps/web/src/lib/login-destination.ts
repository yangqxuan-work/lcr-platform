// 取自 pi-web lib/login-destination.ts（MIT, Copyright (c) 2026 agegr），
// 另外排除登录 / 注册页本身，避免登录后又回到登录页。

export const AUTH_PATHS = new Set(["/login", "/register"]);

/** 只接受本站内的相对路径，防止 ?next= 被用来跳到外站。 */
export function safeLoginDestination(next: string | null, origin: string): string {
  if (!next?.startsWith("/")) return "/";
  try {
    const url = new URL(next, origin);
    if (url.origin !== origin || AUTH_PATHS.has(url.pathname)) return "/";
    return url.pathname + url.search + url.hash;
  } catch {
    return "/";
  }
}

export function currentDestination(): string {
  return safeLoginDestination(new URLSearchParams(window.location.search).get("next"), window.location.origin);
}

/** 未登录时跳转登录页，并记下原本要去的地址。 */
export function loginPathFor(pathname: string, search: string): string {
  const target = pathname + search;
  return target === "/" ? "/login" : `/login?next=${encodeURIComponent(target)}`;
}
