import { useState, type InputHTMLAttributes, type ReactNode, type Ref } from "react";
import { useI18n } from "../hooks/useI18n";
import { authText } from "./auth-text.ts";

interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "id" | "onChange" | "value"> {
  id: string;
  label: ReactNode;
  value: string;
  onChange: (value: string) => void;
  hint?: ReactNode;
  error?: string;
  inputRef?: Ref<HTMLInputElement>;
  /** 输入框右侧的附加按钮，例如显示密码。 */
  trailing?: ReactNode;
}

/**
 * 带可见标签的输入框。出错时错误文字顶替提示，避免两行说同一件事；
 * 显示的那一行通过 aria-describedby 关联，读屏软件会一并读出。
 */
export function TextField({ id, label, value, onChange, hint, error, inputRef, trailing, ...input }: TextFieldProps) {
  const errorId = error ? `${id}-error` : undefined;
  const hintId = hint && !error ? `${id}-hint` : undefined;
  const describedBy = errorId ?? hintId;
  return (
    <div className="auth-field">
      <label htmlFor={id}>{label}</label>
      <div className="auth-input" data-invalid={error ? "true" : undefined}>
        <input
          {...input}
          id={id}
          ref={inputRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
        />
        {trailing}
      </div>
      {error ? <p className="auth-field-error" id={errorId}>{error}</p> : hint && <p className="auth-hint" id={hintId}>{hint}</p>}
    </div>
  );
}

function EyeIcon({ open }: { open: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
      {!open && <line x1="2.5" y1="13.5" x2="13.5" y2="2.5" />}
    </svg>
  );
}

type PasswordFieldProps = Omit<TextFieldProps, "type" | "trailing">;

export function PasswordField(props: PasswordFieldProps) {
  const [visible, setVisible] = useState(false);
  const text = authText(useI18n().locale);
  return (
    <TextField
      {...props}
      type={visible ? "text" : "password"}
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      trailing={
        <button
          type="button"
          className="auth-reveal"
          onClick={() => setVisible((value) => !value)}
          aria-pressed={visible}
          aria-label={text.showPassword}
          title={visible ? text.hidePassword : text.showPassword}
        >
          <EyeIcon open={!visible} />
        </button>
      }
    />
  );
}
