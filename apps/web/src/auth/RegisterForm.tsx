import { useRef, useState, type FormEvent } from "react";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  emailDomainAllowed,
  validateEmail,
  validatePassword,
  type AuthConfig,
  type PublicUser,
} from "@lcr/shared";
import { api } from "../api.ts";
import { useI18n } from "../hooks/useI18n";
import { authText } from "./auth-text.ts";
import { PasswordField, TextField } from "./fields.tsx";
import { toFormError, useFormError, type FieldName } from "./form-error.ts";

interface RegisterFormProps {
  config: AuthConfig;
  email: string;
  onEmailChange: (value: string) => void;
  onSignedIn: (user: PublicUser) => void;
  onPending: (user: PublicUser) => void;
}

export function RegisterForm({ config, email, onEmailChange, onSignedIn, onPending }: RegisterFormProps) {
  const text = authText(useI18n().locale);
  const [password, setPassword] = useState("");
  // 管理后台复制的注册链接带 ?invite=，直接填好。
  const [linkedInvite] = useState(() => new URLSearchParams(window.location.search).get("invite") ?? "");
  const [inviteCode, setInviteCode] = useState(linkedInvite);
  const [busy, setBusy] = useState(false);
  const refs = {
    email: useRef<HTMLInputElement>(null),
    password: useRef<HTMLInputElement>(null),
    inviteCode: useRef<HTMLInputElement>(null),
  };
  const { error, setError, fieldError, clearFor, formError } = useFormError(refs);

  const inviteOnly = config.registrationMode === "invite";
  const domains = config.allowedEmailDomains.map((domain) => `@${domain.replace(/^@/, "")}`);
  // 只有邀请制注册，或管理员发的链接带了邀请码时才显示这一栏。
  const showInvite = inviteOnly || linkedInvite !== "";
  const needsApproval = !inviteOnly && config.requireApproval && !inviteCode.trim();
  // 错误会顶替域名提示，所以域名不符时把允许的域名写进错误里。
  const emailError =
    error?.code === "email_domain_not_allowed" && domains.length > 0
      ? text.domainError(domains.join(", "))
      : fieldError("email");
  // 弱密码只有一个错误码，按实际原因说，不把三条规则一起列出来。
  const passwordError =
    error?.code === "weak_password"
      ? password.length < PASSWORD_MIN_LENGTH ? text.pwTooShort(PASSWORD_MIN_LENGTH)
        : password.length > PASSWORD_MAX_LENGTH ? text.pwTooLong(PASSWORD_MAX_LENGTH)
          : text.pwTooSimple
      : fieldError("password");

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const normalizedEmail = email.trim().toLowerCase();
    const code = inviteCode.trim();
    const invalid =
      (normalizedEmail ? validateEmail(normalizedEmail) : "email_required") ??
      (password ? validatePassword(password, normalizedEmail) : "password_required") ??
      (inviteOnly && !code ? "invite_required" : null) ??
      (!emailDomainAllowed(normalizedEmail, config.allowedEmailDomains) ? "email_domain_not_allowed" : null);
    if (invalid) return setError({ code: invalid });

    setBusy(true);
    setError(null);
    try {
      const { user } = await api.register({
        email: normalizedEmail,
        password,
        ...(code ? { inviteCode: code } : {}),
      });
      if (user.status === "active") onSignedIn(user);
      else onPending(user);
    } catch (error) {
      setError(toFormError(error));
    } finally {
      setBusy(false);
    }
  };

  /** 输入框改动时同时清掉它自己的错误。 */
  const field = (name: FieldName, set: (value: string) => void) => (value: string) => {
    set(value);
    clearFor(name);
  };

  return (
    <form className="auth-form" onSubmit={submit} noValidate aria-busy={busy}>
      <TextField
        id="register-email"
        label={text.email}
        placeholder={text.email}
        type="email"
        inputMode="email"
        autoComplete="email"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={254}
        autoFocus={!email}
        inputRef={refs.email}
        value={email}
        onChange={field("email", onEmailChange)}
        error={emailError}
        hint={domains.length > 0 ? text.domainHint(domains.join(", ")) : undefined}
        readOnly={busy}
      />
      <PasswordField
        id="register-password"
        label={text.password}
        placeholder={text.password}
        autoComplete="new-password"
        maxLength={256}
        inputRef={refs.password}
        value={password}
        onChange={field("password", setPassword)}
        error={passwordError}
        hint={text.passwordHint(PASSWORD_MIN_LENGTH)}
        readOnly={busy}
      />
      {showInvite && (
        <TextField
          id="register-invite"
          label={inviteOnly ? text.invite : text.inviteOptional}
          placeholder={inviteOnly ? text.invite : text.inviteOptional}
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          maxLength={64}
          inputRef={refs.inviteCode}
          value={inviteCode}
          onChange={field("inviteCode", setInviteCode)}
          error={fieldError("inviteCode")}
          hint={inviteOnly ? text.inviteHintOnly : undefined}
          readOnly={busy}
        />
      )}
      <button type="submit" className="btn-primary auth-submit" aria-disabled={busy}>
        {busy ? text.submitting : needsApproval ? text.requestAccess : text.registerButton}
      </button>
      <p className="auth-error" role="alert">{formError}</p>
    </form>
  );
}
