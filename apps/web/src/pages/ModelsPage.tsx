import { ModelsConfig } from "../components/ModelsConfig.tsx";

// 设置 → 模型。实现在 components/ModelsConfig.tsx（原版 pi-web ModelsConfig 的 LCR 版），
// 这里保持旧的页面入口，SettingsPanel 不用改。

export function ModelsPage({ onChanged }: { onChanged?: () => void } = {}) {
  return <ModelsConfig embedded onChanged={onChanged} />;
}