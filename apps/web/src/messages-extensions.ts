import type { ExtensionErrorCode } from "@lcr/shared";

// extensions 相关的错误提示，由 messages.ts 合并进总表。
export const EXTENSIONS_MESSAGES: Record<ExtensionErrorCode, string> = {
  skill_invalid_name: "技能名只能由小写字母、数字和连字符（-）组成，并以字母或数字开头，最多 64 位",
  skill_invalid_description: "请填写一句话说明，最多 400 字，不能换行",
  skill_invalid_content: "请填写技能内容，内容里不能有换行和制表符以外的控制字符",
  skill_too_large: "技能内容超过 50KB 上限，请精简后再保存",
  too_many_skills: "技能最多 30 个，请先删除不用的",
  skill_exists: "同名技能已存在，请直接编辑",
  skill_not_found: "技能不存在或已被删除",
};