import type {
  AuthConfig,
  AuthErrorCode,
  LoginRequest,
  MeResponse,
  OnboardingState,
  RegisterRequest,
  RegisterResponse,
} from "@lcr/shared";

/** 后端错误码，加上只在前端出现的几种。 */
export type ClientErrorCode = AuthErrorCode | "network_error" | "email_required" | "password_required";

export class ApiFailure extends Error {
  readonly status: number;
  readonly code: ClientErrorCode;
  readonly retryAfter?: number;
  /** 后端附带的说明，例如测试 Key 时模型服务返回的错误。 */
  readonly detail?: string;
  constructor(status: number, code: ClientErrorCode, retryAfter?: number, detail?: string) {
    super(code);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.detail = detail;
  }
}

function errorBody(data: unknown): { error?: unknown; retryAfter?: unknown; message?: unknown } {
  return data && typeof data === "object" ? data : {};
}

/** 管理后台也用这个函数，见 apps/admin/src/api.ts。 */
export async function call<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiFailure(0, "network_error");
  }
  if (response.status === 204) return undefined as T;
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const { error, retryAfter, message } = errorBody(data);
    // 没有 { error } 的错误响应不是本服务发的（例如开发代理连不上后端），按连不上处理。
    const code = typeof error === "string" ? (error as AuthErrorCode) : "network_error";
    const seconds = Number(retryAfter ?? response.headers.get("retry-after"));
    throw new ApiFailure(
      response.status,
      code,
      Number.isFinite(seconds) && seconds > 0 ? seconds : undefined,
      typeof message === "string" && message ? message : undefined,
    );
  }
  return data as T;
}

export const api = {
  config: () => call<AuthConfig>("GET", "/api/auth/config"),
  me: () => call<MeResponse>("GET", "/api/auth/me"),
  login: (body: LoginRequest) => call<MeResponse>("POST", "/api/auth/login", body),
  register: (body: RegisterRequest) => call<RegisterResponse>("POST", "/api/auth/register", body),
  logout: () => call<void>("POST", "/api/auth/logout"),
  onboarding: () => call<OnboardingState>("GET", "/api/me/onboarding"),
  finishOnboarding: () => call<void>("POST", "/api/me/onboarding"),
};
