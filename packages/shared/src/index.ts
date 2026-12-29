// 前后端共用的接口类型。后端返回什么、前端收到什么，都以这里为准。

import type { AgentErrorCode } from "./agent.ts";
import type { ChatAuditErrorCode } from "./chat-audit.ts";
import type { ExtensionErrorCode } from "./extensions.ts";
import type { FeedbackErrorCode } from "./feedback.ts";
import type { LegalErrorCode } from "./legal.ts";
import type { ModelErrorCode } from "./models.ts";

export type UserRole = "admin" | "user";

/** pending：自助注册后等待管理员审核；disabled：被管理员停用。 */
export type UserStatus = "active" | "pending" | "disabled";

/** open：任何人可注册；invite：必须有邀请码；closed：关闭注册。 */
export type RegistrationMode = "open" | "invite" | "closed";

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
}

/** GET /api/auth/config：登录页渲染前要知道的注册规则，不需要登录。 */
export interface AuthConfig {
  registrationMode: RegistrationMode;
  /** 允许自己注册的邮箱域名；没配置时不限制域名。 */
  allowedEmailDomains: string[];
  /** 自助注册的账号是否要管理员审核后才能用。 */
  requireApproval: boolean;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface RegisterRequest {
  email: string;
  /** 不填就用邮箱 @ 前面的部分。 */
  displayName?: string;
  password: string;
  inviteCode?: string;
}

/** 注册成功后：active 直接进入；pending 显示"等待审核"。 */
export interface RegisterResponse {
  user: PublicUser;
}

export interface MeResponse {
  user: PublicUser;
}

/** GET /api/me/onboarding：这个账号看过（或跳过）快速开始引导没有。 */
export interface OnboardingState {
  seen: boolean;
}

/** 错误统一返回 { error: 错误码 }，前端按错误码显示中文文案。 */
export type AuthErrorCode =
  | "invalid_credentials"
  | "account_pending"
  | "account_disabled"
  | "too_many_attempts"
  | "registration_closed"
  | "invite_required"
  | "invite_invalid"
  | "email_domain_not_allowed"
  | "email_taken"
  | "invalid_email"
  | "invalid_display_name"
  | "weak_password"
  | "untrusted_origin"
  | "unauthenticated"
  | "bad_request"
  | "not_found"
  | "internal_error"
  // 以下只出现在管理接口
  | "forbidden"
  | "user_not_found"
  | "invite_not_found"
  | "cannot_change_self"
  | "invalid_domain"
  // 以下只出现在对话接口
  | AgentErrorCode
  | ModelErrorCode
  | ExtensionErrorCode
  | FeedbackErrorCode
  | ChatAuditErrorCode
  | LegalErrorCode;

export interface ApiError {
  error: AuthErrorCode;
  /** 限流时返回，单位秒。 */
  retryAfter?: number;
  /** 对话接口的补充说明，例如模型服务返回的错误。 */
  message?: string;
  /** 发消息失败时为 false，前端把消息放回输入框。 */
  accepted?: false;
}

export * from "./validation.ts";
export * from "./admin.ts";
export * from "./agent.ts";
export * from "./feedback.ts";
export * from "./models.ts";
export * from "./extensions.ts";
export * from "./chat-audit.ts";
export * from "./legal.ts";
export * from "./legal-public.ts";
export * from "./wechat.ts";
