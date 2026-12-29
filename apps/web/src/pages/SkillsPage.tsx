import { SkillsConfig } from "../components/SkillsConfig.tsx";

// 设置 → 技能。实现在 components/SkillsConfig.tsx（原版 pi-web SkillsConfig 的 LCR 版），
// 这里保持旧的页面入口，SettingsPanel 不用改。

export function SkillsPage() {
  return <SkillsConfig embedded />;
}