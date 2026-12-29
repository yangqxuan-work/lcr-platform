import type {
  SetSkillEnabledRequest,
  UpdateSkillRequest,
  UpsertSkillRequest,
  UserSkillDetail,
  UserSkillsResponse,
} from "@lcr/shared";
import { call } from "../api.ts";

// 设置 → 技能 的接口客户端。路径和响应形状见 server/src/agent/extension-routes.ts。

export const extensionsApi = {
  skills: () => call<UserSkillsResponse>("GET", "/api/me/skills"),
  createSkill: (body: UpsertSkillRequest) => call<UserSkillDetail>("POST", "/api/me/skills", body),
  updateSkill: (name: string, body: UpdateSkillRequest) =>
    call<UserSkillDetail>("PUT", `/api/me/skills/${encodeURIComponent(name)}`, body),
  setSkillEnabled: (name: string, body: SetSkillEnabledRequest) =>
    call<{ success: true } & UserSkillDetail>("PATCH", `/api/me/skills/${encodeURIComponent(name)}`, body),
  deleteSkill: (name: string) => call<{ success: true }>("DELETE", `/api/me/skills/${encodeURIComponent(name)}`),
  searchSkills: (query: string) => call<SkillMarketSearchResponse>("POST", "/api/me/skills/search", { query }),
  installSkill: (pkg: string) => call<SkillMarketInstallResponse>("POST", "/api/me/skills/install", { package: pkg }),
};

/** skills.sh 搜索返回的一行（形状见 server/src/agent/skill-market.ts）。 */
export interface SkillMarketItem {
  /** "owner/repo@skill"，安装时原样传回。 */
  package: string;
  /** 技能名，和本地技能目录名一致。 */
  name: string;
  /** 展示用安装量，例如 "1.2K"；没有时是空串。 */
  installs: string;
  /** 技能在 skills.sh 上的页面；没有时是空串。 */
  url: string;
}

export interface SkillMarketSearchResponse {
  results: SkillMarketItem[];
}

export interface SkillMarketInstallResponse {
  success: true;
  skill: UserSkillDetail;
}