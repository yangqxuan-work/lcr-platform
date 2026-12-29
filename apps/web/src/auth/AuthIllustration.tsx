import { useI18n } from "../hooks/useI18n";
import { AnswerPreview } from "./AnswerPreview.tsx";
import { authText } from "./auth-text.ts";

/** 登录页右侧（宽屏才显示）：一段检索回答示例。 */
export function AuthIllustration() {
  const { locale } = useI18n();
  const text = authText(locale);
  return (
    <aside className="auth-art" aria-label={text.illustrationAlt}>
      <AnswerPreview />
    </aside>
  );
}
