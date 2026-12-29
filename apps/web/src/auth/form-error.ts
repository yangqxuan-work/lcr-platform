import { useEffect, useState, type RefObject } from "react";
import { ApiFailure, type ClientErrorCode } from "../api.ts";
import { useI18n } from "../hooks/useI18n";
import { authErrorText } from "./auth-text.ts";

export type FieldName = "email" | "password" | "inviteCode";

/** 能对应到某个输入框的错误，显示在该输入框下面；其余显示在表单底部。 */
const FIELD_OF: Partial<Record<ClientErrorCode, FieldName>> = {
  email_required: "email",
  invalid_email: "email",
  email_taken: "email",
  email_domain_not_allowed: "email",
  password_required: "password",
  weak_password: "password",
  invite_required: "inviteCode",
  invite_invalid: "inviteCode",
};

export interface FormError {
  code: ClientErrorCode;
  retryAfter?: number;
}

export function toFormError(error: unknown): FormError {
  return error instanceof ApiFailure ? { code: error.code, retryAfter: error.retryAfter } : { code: "internal_error" };
}

/**
 * 表单错误状态。出错后把焦点移到出错的输入框；密码错误时选中密码方便重输。
 * 放在 effect 里做，等错误渲染出来、aria-describedby 关联好之后再聚焦，读屏软件会读出错误。
 */
export function useFormError(refs: Partial<Record<FieldName, RefObject<HTMLInputElement | null>>>) {
  const [error, setError] = useState<FormError | null>(null);
  const { locale } = useI18n();

  useEffect(() => {
    if (!error) return;
    if (error.code === "invalid_credentials") {
      refs.password?.current?.focus();
      refs.password?.current?.select();
      return;
    }
    const field = FIELD_OF[error.code];
    if (field) refs[field]?.current?.focus();
    // refs 里都是 useRef 对象，不随渲染变化，所以只依赖 error。
  }, [error]);

  return {
    error,
    setError,
    /** 某个输入框下要显示的错误文字。 */
    fieldError(field: FieldName): string | undefined {
      return error && FIELD_OF[error.code] === field ? authErrorText(locale, error.code, error.retryAfter) : undefined;
    },
    /** 改了某个输入框，就清掉它自己的错误。 */
    clearFor(field: FieldName) {
      if (error && FIELD_OF[error.code] === field) setError(null);
    },
    formError: error && !FIELD_OF[error.code] ? authErrorText(locale, error.code, error.retryAfter) : "",
  };
}
