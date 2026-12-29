import { DISPLAY_NAME_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@lcr/shared";
import type { ClientErrorCode } from "./api.ts";
import { translate } from "./lib/i18n/current.ts";

// 接口错误码 → 当前界面语言的提示。文案在 lib/i18n/messages/parts/errors.ts（键 err.<错误码>）。

function waitText(seconds: number): string {
  return seconds > 90
    ? translate("err.waitMinutes", { n: Math.ceil(seconds / 60) })
    : translate("err.waitSeconds", { n: seconds });
}

function lookup(code: string, params: Record<string, string | number> = {}): string | undefined {
  const key = `err.${code}`;
  const text = translate(key, params);
  return text === key ? undefined : text;
}

export function errorText(code: ClientErrorCode, retryAfter?: number): string {
  const params = { wait: code === "too_many_attempts" ? waitText(retryAfter ?? 1) : "", max: DISPLAY_NAME_MAX_LENGTH, min: PASSWORD_MIN_LENGTH };
  return lookup(code, params) ?? lookup("internal_error") ?? "";
}
