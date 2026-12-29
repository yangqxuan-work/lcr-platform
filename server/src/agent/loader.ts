import { DefaultResourceLoader, SettingsManager, type InlineExtension } from "@earendil-works/pi-coding-agent";

// 资源加载器（ADR D6）：关掉 Pi 自己发现扩展、技能、模板、主题和 AGENTS.md 的功能，
// 只用我们明确给出的系统提示词、技能目录、模板目录和扩展。

export interface LoaderOptions {
  cwd: string;
  agentDir: string;
  systemPrompt: string;
  now: Date;
  extensions: InlineExtension[];
  extensionPaths?: string[];
  skillDirs?: string[];
  promptDirs?: string[];
  themePaths?: string[];
  /** 用户自定义技能段（见 skills-store.ts），原样追加到系统提示词末尾。 */
  userSkillPrompt?: string;
}

/** 用服务器本地时区的日期，模型据此判断信息新不新。 */
export function todayLine(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `今天是 ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}。`;
}

export async function createLoader(options: LoaderOptions): Promise<DefaultResourceLoader> {
  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    settingsManager: SettingsManager.inMemory(),
    additionalExtensionPaths: options.extensionPaths ?? [],
    additionalSkillPaths: options.skillDirs ?? [],
    additionalPromptTemplatePaths: options.promptDirs ?? [],
    additionalThemePaths: options.themePaths ?? [],
    extensionFactories: options.extensions,
    systemPrompt: options.systemPrompt,
    appendSystemPrompt: [todayLine(options.now), ...(options.userSkillPrompt ? [options.userSkillPrompt] : [])],
  });
  await loader.reload();
  return loader;
}
