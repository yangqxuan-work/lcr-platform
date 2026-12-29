import { useRef, useState, type FormEvent } from "react";
import type { PublicUser } from "@lcr/shared";
import { api } from "../api.ts";
import { useI18n } from "../hooks/useI18n";
import { authText } from "./auth-text.ts";
import { PasswordField, TextField } from "./fields.tsx";
import { toFormError, useFormError } from "./form-error.ts";

interface LoginFormProps {
  email: string;
  onEmailChange: (value: string) => void;
  onSignedIn: (user: PublicUser) => void;
}

// 提交期间输入框只读、按钮用 aria-disabled，而不是 disabled：
// 被禁用的元素会丢掉焦点，键盘和读屏用户会不知道自己在哪。
export function LoginForm({ email, onEmailChange, onSignedIn }: LoginFormProps) {
  const text = authText(useI18n().locale);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const { setError, fieldError, clearFor, formError } = useFormError({ email: emailRef, password: passwordRef });

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = email.trim();
    if (!trimmed) return setError({ code: "email_required" });
    if (!password) return setError({ code: "password_required" });
    setBusy(true);
    setError(null);
    try {
      const { user } = await api.login({ email: trimmed, password });
      onSignedIn(user);
    } catch (error) {
      setError(toFormError(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="auth-form" onSubmit={submit} noValidate aria-busy={busy}>
      <TextField
        id="login-email"
        label={text.email}
        placeholder={text.email}
        type="email"
        inputMode="email"
        autoComplete="username"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={254}
        autoFocus={!email}
        inputRef={emailRef}
        value={email}
        onChange={(value) => {
          onEmailChange(value);
          clearFor("email");
        }}
        error={fieldError("email")}
        readOnly={busy}
      />
      <PasswordField
        id="login-password"
        label={text.password}
        placeholder={text.password}
        autoComplete="current-password"
        maxLength={256}
        autoFocus={Boolean(email)}
        inputRef={passwordRef}
        value={password}
        onChange={(value) => {
          setPassword(value);
          clearFor("password");
        }}
        error={fieldError("password")}
        readOnly={busy}
      />
      <button type="submit" className="btn-primary auth-submit" aria-disabled={busy}>
        {busy ? text.loggingIn : text.loginButton}
      </button>
      <p className="auth-error" role="alert">{formError}</p>
      <p className="auth-hint">{text.forgotHelp}</p>
    </form>
  );
}
