export interface InitialNavigation {
  sessionId: string | null;
}

// LCR：只有一个工作目录（/workspace），?cwd= 参数已无意义，只认 ?session=。
export function getInitialNavigation(searchParams: Pick<URLSearchParams, "get">): InitialNavigation {
  return {
    sessionId: searchParams.get("session")?.trim() || null,
  };
}