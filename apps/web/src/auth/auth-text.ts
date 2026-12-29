import type { Locale } from "@/lib/i18n/types";
import type { ClientErrorCode } from "../api.ts";
import { errorText } from "../messages.ts";

export interface PreviewText {
  title: string;
  lede: string;
  header: string;
  userMessage: string;
  toolSearch: string;
  toolEvidence: string;
  evidenceTitle: string;
  evidenceSource: string;
  quoteBefore: string;
  quoteMark: string;
  quoteAfter: string;
  similarTitle: string;
  similar: string;
  verified: string;
  caption: string;
}

export interface AuthText {
  titleLogin: string;
  titleRegister: string;
  appName: string;
  subtitle: string;
  tabLogin: string;
  tabRegister: string;
  tabsLabel: string;
  email: string;
  password: string;
  invite: string;
  inviteOptional: string;
  showPassword: string;
  hidePassword: string;
  loginButton: string;
  loggingIn: string;
  registerButton: string;
  requestAccess: string;
  submitting: string;
  forgotHelp: string;
  closedFootnote: string;
  passwordHint: (min: number) => string;
  inviteHintOnly: string;
  domainHint: (domains: string) => string;
  domainError: (domains: string) => string;
  pwTooShort: (min: number) => string;
  pwTooLong: (max: number) => string;
  pwTooSimple: string;
  pendingTitle: string;
  pendingBody: (email: string) => string;
  backToLogin: string;
  loading: string;
  retry: string;
  language: string;
  preview: PreviewText;
  illustrationAlt: string;
}

const zhCN: AuthText = {
  titleLogin: "登录",
  titleRegister: "注册",
  appName: "刑事类案检索",
  subtitle: "刑事案件类案检索 · 关键事实逐句标注",
  tabLogin: "登录",
  tabRegister: "注册",
  tabsLabel: "登录或注册",
  email: "邮箱",
  password: "密码",
  invite: "邀请码",
  inviteOptional: "邀请码（选填）",
  showPassword: "显示密码",
  hidePassword: "隐藏密码",
  loginButton: "登录",
  loggingIn: "正在登录…",
  registerButton: "注册",
  requestAccess: "提交注册申请",
  submitting: "正在提交…",
  forgotHelp: "忘记密码，请联系管理员。",
  closedFootnote: "没有账号，请联系管理员",
  passwordHint: (min) => `至少 ${min} 位`,
  inviteHintOnly: "向管理员索取，注册后直接开通",
  domainHint: (d) => `仅限 ${d} 邮箱`,
  domainError: (d) => `只能用 ${d} 邮箱注册`,
  pwTooShort: (min) => `密码至少 ${min} 位`,
  pwTooLong: (max) => `密码最多 ${max} 位`,
  pwTooSimple: "密码太简单：不能全是同一个字符、不能和邮箱前缀相同，也不能是常见的弱密码",
  pendingTitle: "注册申请已提交",
  pendingBody: (email) => `管理员审核通过后，就可以用 ${email} 登录了。`,
  backToLogin: "返回登录",
  loading: "正在加载…",
  retry: "重试",
  language: "界面语言",
  preview: {
    title: "每个相似点，都有案例原文可查",
    lede: "选一个案情，智能体检索相近的案例，把和案情相近的原文句子摆出来，再写出逐点引用原文的对比。",
    header: "待检案情　夜间撬窗入室盗窃",
    userMessage: "李某夜间撬开住户的窗户进入室内，盗走现金3000元。请检索相近的案例。",
    toolSearch: "检索类案",
    toolEvidence: "取证据句",
    evidenceTitle: "证据句",
    evidenceSource: "案例 A · 案件基本情况",
    quoteBefore: "被告人李某于2022年8月夜间，",
    quoteMark: "撬开某住户的窗户进入室内",
    quoteAfter: "，盗走现金3000元。",
    similarTitle: "相近之处",
    similar: "两案都是夜间撬窗入室，所取财物都是现金。",
    verified: "引文已和案例原文逐字核对",
    caption: "示例对话，案情和案例均为虚构。检索线索，不构成法律意见。",
  },
  illustrationAlt: "类案检索回答示例：引用案例原文的证据句",
};

const zhTW: AuthText = {
  ...zhCN,
  titleLogin: "登入",
  titleRegister: "註冊",
  appName: "法律類案檢索",
  subtitle: "證據可追溯的類案檢索",
  tabLogin: "登入",
  tabRegister: "註冊",
  tabsLabel: "登入或註冊",
  email: "電子郵件",
  password: "密碼",
  invite: "邀請碼",
  inviteOptional: "邀請碼（選填）",
  showPassword: "顯示密碼",
  hidePassword: "隱藏密碼",
  loginButton: "登入",
  loggingIn: "正在登入…",
  registerButton: "註冊",
  requestAccess: "提交註冊申請",
  submitting: "正在提交…",
  forgotHelp: "忘記密碼，請聯絡管理員。",
  closedFootnote: "沒有帳號，請聯絡管理員",
  passwordHint: (min) => `至少 ${min} 位`,
  inviteHintOnly: "向管理員索取，註冊後直接開通",
  domainHint: (d) => `僅限 ${d} 信箱`,
  domainError: (d) => `只能用 ${d} 信箱註冊`,
  pwTooShort: (min) => `密碼至少 ${min} 位`,
  pwTooLong: (max) => `密碼最多 ${max} 位`,
  pwTooSimple: "密碼太簡單：不能全是同一個字元、不能和信箱前綴相同，也不能是常見的弱密碼",
  pendingTitle: "註冊申請已提交",
  pendingBody: (email) => `管理員審核通過後，就可以用 ${email} 登入了。`,
  backToLogin: "返回登入",
  loading: "正在載入…",
  retry: "重試",
  language: "介面語言",
  preview: {
    title: "每個相似點，都有案例原文可查",
    lede: "選一個案情，智慧體檢索相近的案例，把和案情相近的原文句子擺出來，再寫出逐點引用原文的對比。",
    header: "待檢案情　夜間撬窗入室竊盜",
    userMessage: "李某夜間撬開住戶的窗戶進入室內，盜走現金3000元。請檢索相近的案例。",
    toolSearch: "檢索類案",
    toolEvidence: "取證據句",
    evidenceTitle: "證據句",
    evidenceSource: "案例 A · 案件基本情況",
    quoteBefore: "被告人李某於2022年8月夜間，",
    quoteMark: "撬開某住戶的窗戶進入室內",
    quoteAfter: "，盜走現金3000元。",
    similarTitle: "相近之處",
    similar: "兩案都是夜間撬窗入室，所取財物都是現金。",
    verified: "引文已和案例原文逐字核對",
    caption: "示例對話，案情和案例均為虛構。檢索線索，不構成法律意見。",
  },
  illustrationAlt: "類案檢索回答示例：引用案例原文的證據句",
};

const en: AuthText = {
  titleLogin: "Log in",
  titleRegister: "Register",
  appName: "Legal Case Retrieval",
  subtitle: "Case retrieval with traceable evidence",
  tabLogin: "Log in",
  tabRegister: "Register",
  tabsLabel: "Log in or register",
  email: "Email",
  password: "Password",
  invite: "Invite code",
  inviteOptional: "Invite code (optional)",
  showPassword: "Show password",
  hidePassword: "Hide password",
  loginButton: "Log in",
  loggingIn: "Logging in…",
  registerButton: "Create account",
  requestAccess: "Request access",
  submitting: "Submitting…",
  forgotHelp: "Forgot your password? Contact an administrator.",
  closedFootnote: "No account? Contact an administrator.",
  passwordHint: (min) => `At least ${min} characters`,
  inviteHintOnly: "Ask an administrator; you get access right away",
  domainHint: (d) => `${d} emails only`,
  domainError: (d) => `Register with a ${d} email`,
  pwTooShort: (min) => `Use at least ${min} characters`,
  pwTooLong: (max) => `Use at most ${max} characters`,
  pwTooSimple: "Too easy to guess: not one repeated character, not your email name, and not a common password",
  pendingTitle: "Request submitted",
  pendingBody: (email) => `Once an administrator approves it, you can log in with ${email}.`,
  backToLogin: "Back to log in",
  loading: "Loading…",
  retry: "Try again",
  language: "Language",
  preview: {
    title: "Every similarity points to the case text",
    lede: "Pick a query case. The agent searches for similar cases, shows the sentences closest to your facts, then writes a comparison that quotes the original text for each point.",
    header: "Query case: night-time burglary through a window",
    userMessage: "Li pried open a resident's window at night, entered the room and took 3,000 yuan in cash. Find similar cases.",
    toolSearch: "Search similar cases",
    toolEvidence: "Get evidence sentences",
    evidenceTitle: "Evidence sentence",
    evidenceSource: "Case A · Facts of the case",
    quoteBefore: "In August 2022, at night, defendant Li ",
    quoteMark: "pried open a resident's window and entered the room",
    quoteAfter: " and took 3,000 yuan in cash.",
    similarTitle: "Similarities",
    similar: "Both cases are night-time entries through a window, and in both the property taken was cash.",
    verified: "Quote checked word for word against the case text",
    caption: "Sample conversation; the facts and cases are fictional. Retrieval clues only, not legal advice.",
  },
  illustrationAlt: "Sample retrieval answer quoting an evidence sentence from a case",
};

const TEXTS: Record<Locale, AuthText> = { "zh-CN": zhCN, "zh-TW": zhTW, en };

export function authText(locale: Locale): AuthText {
  return TEXTS[locale] ?? zhCN;
}

type Partial3 = Partial<Record<ClientErrorCode, string>>;

const ERRORS_TW: Partial3 = {
  invalid_credentials: "信箱或密碼不正確",
  account_pending: "帳號還在等待管理員審核，通過後就能登入",
  account_disabled: "帳號已停用，請聯絡管理員",
  registration_closed: "暫不開放註冊，請聯絡管理員開通帳號",
  invite_required: "請填寫邀請碼",
  invite_invalid: "邀請碼無效、已過期或已用完",
  email_domain_not_allowed: "這個信箱網域不能註冊",
  email_taken: "這個信箱已經註冊過，請直接登入",
  invalid_email: "信箱格式不正確",
  invalid_display_name: "請填寫姓名，最多 40 個字",
  weak_password: "密碼太簡單或長度不符",
  untrusted_origin: "頁面網址不對，請用管理員提供的網址開啟",
  internal_error: "服務出錯了，請稍後再試",
  network_error: "連不上服務，請檢查網路或稍後再試",
  email_required: "請填寫信箱",
  password_required: "請填寫密碼",
  bad_request: "填寫的內容格式不對",
};

const ERRORS_EN: Partial3 = {
  invalid_credentials: "Wrong email or password",
  account_pending: "Your account is waiting for administrator approval",
  account_disabled: "This account is disabled. Contact an administrator",
  registration_closed: "Registration is closed. Contact an administrator for an account",
  invite_required: "Enter an invite code",
  invite_invalid: "This invite code is invalid, expired or used up",
  email_domain_not_allowed: "This email domain can't register",
  email_taken: "This email is already registered. Log in instead",
  invalid_email: "That doesn't look like an email address",
  invalid_display_name: "Enter your name (up to 40 characters)",
  weak_password: "Password is too weak or the wrong length",
  untrusted_origin: "Wrong page address. Open it with the address your administrator gave you",
  internal_error: "Something went wrong. Try again in a moment",
  network_error: "Can't reach the service. Check your connection and try again",
  email_required: "Enter your email",
  password_required: "Enter your password",
  bad_request: "Some of the entries are not in the right format",
};

function wait(locale: Locale, seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  if (locale === "en") return seconds > 90 ? `about ${minutes} min` : `${seconds} s`;
  return seconds > 90 ? `約 ${minutes} 分鐘` : `${seconds} 秒`;
}

export function authErrorText(locale: Locale, code: ClientErrorCode, retryAfter?: number): string {
  if (locale === "zh-CN") return errorText(code, retryAfter);
  if (code === "too_many_attempts") {
    const w = wait(locale, retryAfter ?? 1);
    if (locale === "en") return `Too many attempts. Try again in ${w}`;
    return `嘗試次數過多，請${w}後再試`;
  }
  const table = locale === "en" ? ERRORS_EN : ERRORS_TW;
  return table[code] ?? errorText(code, retryAfter);
}
