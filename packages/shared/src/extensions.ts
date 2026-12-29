// 用户技能（/api/me/skills）和管理端插件（/api/admin/plugins）的共用类型。

// ---- 用户技能 ----
// 每个用户自己的技能：data/users/<id>/skills/<name>/SKILL.md（ADR D5）。
// 技能文本是用户自己填的提示词，只由服务端注入到自己的会话提示词里，文件接口不可见。

/** 技能名（同时是目录名）：小写字母、数字、连字符，以字母或数字开头。 */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** 每个用户最多多少个技能。 */
export const MAX_USER_SKILLS = 30;
/** 技能说明最多多少字。 */
export const MAX_SKILL_DESCRIPTION = 400;
/** 技能正文（内容）的大小上限（字节）。 */
export const MAX_SKILL_BODY_BYTES = 50 * 1024;
/** 所有开启的技能注入提示词的总大小上限（字节）；超过的后面的技能不注入。 */
export const MAX_SKILL_PROMPT_BYTES = 40 * 1024;
/** 技能文件和 Pi 的约定保持一致。 */
export const SKILL_FILE_NAME = "SKILL.md";

export type ExtensionErrorCode =
  | "skill_invalid_name"
  | "skill_invalid_description"
  | "skill_invalid_content"
  | "skill_too_large"
  | "too_many_skills"
  | "skill_exists"
  | "skill_not_found";

export interface UserSkillSummary {
  /** 技能名，也是 data/users/<id>/skills/ 下的目录名。 */
  name: string;
  description: string;
  enabled: boolean;
  updatedAt: number;
  /** 已开启，但注入总量超限没进提示词的技能（页面要提示）。 */
  truncated?: boolean;
}

export interface UserSkillDetail extends UserSkillSummary {
  content: string;
  size: number;
}

export interface UserSkillsResponse {
  /** 带正文的完整列表（编辑表单要回填内容），按名字排序。 */
  skills: UserSkillDetail[];
  maxSkills: number;
  maxBodyBytes: number;
}

export interface UpsertSkillRequest {
  name: string;
  description: string;
  content: string;
  /** 不传时新建默认开启。 */
  enabled?: boolean;
}

export interface UpdateSkillRequest {
  description: string;
  content: string;
}

export interface SetSkillEnabledRequest {
  enabled: boolean;
}

// ---- 百度账号授权 ----
// 内置的 ku-doc-manage（如流知识库）等技能要用使用者自己的 ugate token 调用公司接口。
// token 只保存在服务器上该用户自己的目录里，接口只回显用户名和末四位。

/** 百度用户名（邮箱前缀）：小写字母、数字、点、下划线、连字符。 */
export const BAIDU_USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,39}$/;

const UGATE_JWT = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/;
const UGATE_PLAIN = /^[A-Za-z0-9._~+/=-]{20,2048}$/;

/**
 * 从粘贴的内容里取出 ugate token：官网复制来的是「ugate token: xxx，使用 get-ugate-token 技能去缓存这个 token」，
 * 也可能是 {"token": "xxx"} 或只有 token 本身。找不到返回 null。
 */
export function extractUgateToken(text: string): string | null {
  let source = text.trim();
  if (source.startsWith("{")) {
    try {
      const parsed = JSON.parse(source) as { token?: unknown };
      if (typeof parsed.token === "string") source = parsed.token.trim();
    } catch {
      // 不是 JSON 就按原文找。
    }
  }
  const jwt = UGATE_JWT.exec(source);
  if (jwt) return jwt[0];
  const plain = source.replace(/^ugate\s*token\s*[:：]\s*/i, "");
  return UGATE_PLAIN.test(plain) ? plain : null;
}

export interface BaiduAccountSummary {
  configured: boolean;
  username?: string;
  /** token 末四位，用来确认填的是哪一个。 */
  last4?: string;
  updatedAt?: number;
}

export interface SetBaiduAccountRequest {
  username: string;
  token: string;
}

// ---- 插件 ----
// 插件通过项目专用 Pi 包管理器安装，只有管理员能看到和控制；用户侧没有插件接口。

/** /api/admin/plugins 里的一项，包含后台才有的信息。 */
export interface AdminPluginEntry {
  id: string;
  name: string;
  description: string;
  defaultEnabled: boolean;
  version: string;
  source: string;
  installed: boolean;
  /** 缺少安装或配置时的实际原因。 */
  reason?: string;
  /** 全局可用性与默认开关相互独立。 */
  available: boolean;
  /** 实际对所有用户生效：全局可用且默认开启。 */
  active: boolean;
}

export interface AdminPluginsResponse {
  plugins: AdminPluginEntry[];
  /** 安装、注销插件的命令行提示，只展示不执行。 */
  installHint: string;
}

export interface SetPluginAvailableRequest {
  available: boolean;
}