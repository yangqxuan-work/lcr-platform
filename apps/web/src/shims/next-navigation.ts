// pi-web 是 Next 应用，这里给搬过来的组件提供它们用到的那一小部分 next/navigation。
// 本应用是单页应用，只用地址栏的查询参数记住当前会话，不需要真正的路由。

export interface AppRouter {
  replace(href: string, options?: { scroll?: boolean }): void;
  push(href: string, options?: { scroll?: boolean }): void;
}

function navigate(href: string, mode: "replace" | "push") {
  const url = new URL(href, window.location.href);
  if (url.origin !== window.location.origin) return;
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (mode === "replace") window.history.replaceState(window.history.state, "", next);
  else window.history.pushState(null, "", next);
}

const router: AppRouter = {
  replace: (href) => navigate(href, "replace"),
  push: (href) => navigate(href, "push"),
};

export function useRouter(): AppRouter {
  return router;
}

/** 只在首次渲染时读一次（AppShell 就是这么用的），之后地址栏的变化不会触发重新渲染。 */
export function useSearchParams(): URLSearchParams {
  return new URLSearchParams(window.location.search);
}
