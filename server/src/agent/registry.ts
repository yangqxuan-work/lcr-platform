import fs from "node:fs";
import path from "node:path";
import {
  createAgentSession,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ServerConfig } from "../config.ts";
import type { Database } from "../db.ts";
import { AuthFailure } from "../auth/routes.ts";
import type { ChatAuditStore } from "../audit/maintenance.ts";
import { delistedModels, liveCatalog, type ModelCatalog } from "./catalog.ts";
import { createGuardExtension } from "./guard-extension.ts";
import type { ErfClient } from "../legal/client.ts";
import { createLegalTools, LEGAL_TOOL_NAMES, type LegalSessionState } from "../legal/tools.ts";
import { bindLegalContext, recordSessionSearch, restoreLegalContext } from "../legal/context.ts";
import type { LegalChatContext } from "@lcr/shared";
import { createStatuteTools, STATUTE_TOOL_NAMES } from "../legal/statute-tools.ts";
import type { PkulawClient } from "../pkulaw/client.ts";
import { LiveSession } from "./live-session.ts";
import { createLoader } from "./loader.ts";
import { PathGuard } from "./path-guard.ts";
import { createFileTools, FILE_TOOL_NAMES } from "./tools.ts";
import { createSkillsStore } from "./skills-store.ts";
import { withToolArgumentRepair } from "./tool-args-repair.ts";
import { createCatalogRuntime, defaultKeyTester, UserAgent, type KeyTester, type RuntimeFactory } from "./user-agent.ts";
import type { CustomProviderProbe } from "./custom-providers.ts";
import type { LoadedPlugins } from "./plugins.ts";

// 对话会话的登记处（ADR D5–D7）。每个用户一套目录和模型运行时，会话只能被创建它的用户访问。

export const MAIN_TOOL_NAMES = [...FILE_TOOL_NAMES, ...LEGAL_TOOL_NAMES, ...STATUTE_TOOL_NAMES] as const;
const SKILL_NAME = "lcr-legal-agent";
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/;
const DEFAULT_IDLE_MS = 10 * 60_000;
// 和 Pi 命令行的 HTTP 空闲超时一致；要大于自动重试的最长等待（60 秒）和联网工具的超时（30～60 秒）。
const DEFAULT_STALL_MS = 5 * 60_000;
const DEFAULT_MAX_RUN_MS = 30 * 60_000;

export interface AgentRegistryOptions {
  config: Pick<ServerConfig, "agentRoot" | "usersDir" | "systemDir">;
  catalog: ModelCatalog;
  /** 法律检索服务客户端，工具和路由共用。 */
  erf: ErfClient;
  /** 北大法宝客户端；不传时不提供法条工具。 */
  pkulaw?: PkulawClient;
  /** 预留的数据库句柄；不传时相关记录不落库（测试等场景）。 */
  db?: Database;
  testKey?: KeyTester;
  createRuntime?: RuntimeFactory;
  customProbe?: CustomProviderProbe;
  /** 会话启动时加载管理员开放的插件；不传表示没有插件（见 plugins.ts，入口只读不执行时返回空）。 */
  loadPlugins?: () => Promise<LoadedPlugins>;
  /** 对话审计（批 E）；不传表示不记录（测试等场景）。 */
  auditStore?: ChatAuditStore;
  idleMs?: number;
  stallMs?: number;
  maxRunMs?: number;
  now?: () => Date;
}

export interface NewSessionOptions {
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
}

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id);
}

export class AgentRegistry {
  catalog: ModelCatalog;
  private readonly options: AgentRegistryOptions;
  private readonly systemPrompt: string;
  private readonly users = new Map<string, Promise<UserAgent>>();
  private readonly sessions = new Map<string, LiveSession>();
  /** 每个运行中会话的法律检索状态，对话关联的检索绑定在这里。 */
  private readonly legalStates = new Map<string, LegalSessionState>();
  /** 同一个会话同时只启动一次；第二个请求等第一个的结果。 */
  private readonly starting = new Map<string, Promise<LiveSession>>();

  constructor(options: AgentRegistryOptions) {
    this.options = options;
    this.catalog = options.catalog;
    this.systemPrompt = fs.readFileSync(path.join(options.config.agentRoot, "SYSTEM.md"), "utf8").trim();
  }

  /** 技能目录（含案例卡），助手可以读。 */
  get skillDir(): string {
    return path.join(this.options.config.agentRoot, "skills", SKILL_NAME);
  }

  private async pluginExtensions(): Promise<LoadedPlugins> {
    if (this.options.loadPlugins) return this.options.loadPlugins();
    return { inline: [], allowedTools: [], webEnabled: false };
  }

  user(userId: string): Promise<UserAgent> {
    let user = this.users.get(userId);
    if (!user) {
      // 用户只拿到上架的模型；后台改目录后 reloadCatalog 会清掉缓存，下次进来按新目录建。
      user = UserAgent.load(this.options.config.usersDir, userId, liveCatalog(this.catalog), {
        testKey: this.options.testKey ?? defaultKeyTester,
        createRuntime: this.options.createRuntime ?? createCatalogRuntime,
        ...(this.options.customProbe ? { customProbe: this.options.customProbe } : {}),
        delisted: delistedModels(this.catalog),
      }).then((loaded) => loaded);
      user.catch(() => this.users.delete(userId));
      this.users.set(userId, user);
    }
    return user;
  }

  /** 后台保存新目录后调用：之后新建的用户运行时立即生效，正在跑的会话继续用旧的。 */
  reloadCatalog(catalog: ModelCatalog): void {
    this.catalog = catalog;
    this.users.clear();
  }

  /** 正在运行的会话，不属于这个用户时当作不存在。 */
  live(userId: string, sessionId: string): LiveSession | null {
    const session = this.sessions.get(sessionId);
    return session && session.ownerId === userId && session.isAlive() ? session : null;
  }

  /** 这个用户的会话文件；id 格式不对或不在他自己的目录里返回 undefined。 */
  async sessionFile(userId: string, sessionId: string): Promise<string | undefined> {
    if (!isValidSessionId(sessionId)) return undefined;
    const { dirs } = await this.user(userId);
    return SessionManager.findById(dirs.workspaceDir, sessionId, dirs.sessionsDir);
  }

  runningSessionIds(userId: string): string[] {
    return [...this.sessions.values()].filter((session) => session.ownerId === userId && session.isRunning()).map((session) => session.id);
  }

  /** 打开已有会话；找不到返回 null。 */
  async open(userId: string, sessionId: string): Promise<LiveSession | null> {
    const existing = this.live(userId, sessionId);
    if (existing) return existing;
    const key = `${userId}:${sessionId}`;
    const pending = this.starting.get(key);
    if (pending) return pending;
    const file = await this.sessionFile(userId, sessionId);
    if (!file) return null;
    const start = (async () => {
      const user = await this.user(userId);
      const manager = SessionManager.open(file, user.dirs.sessionsDir, user.dirs.workspaceDir);
      // 会话沿用上次的模型（仍在当前模式的候选里时）；旧会话里不在候选的模型会按当前模式换掉。
      const model = user.defaultModel(manager.buildSessionContext().model);
      return this.start(user, manager, model);
    })();
    this.starting.set(key, start);
    try {
      return await start;
    } finally {
      this.starting.delete(key);
    }
  }

  async create(userId: string, options: NewSessionOptions = {}): Promise<LiveSession> {
    const user = await this.user(userId);
    const model = options.provider && options.modelId ? user.resolveModel(options.provider, options.modelId) : user.defaultModel();
    const session = await this.start(user, SessionManager.create(user.dirs.workspaceDir, user.dirs.sessionsDir), model);
    if (options.thinkingLevel) await session.send({ type: "set_thinking_level", level: options.thinkingLevel });
    return session;
  }

  private async start(user: UserAgent, sessionManager: SessionManager, model?: ReturnType<UserAgent["resolveModel"]>): Promise<LiveSession> {
    const { dirs } = user;
    const { agentRoot } = this.options.config;
    const now = this.options.now?.() ?? new Date();
    // 用户自己的技能：只把内容注入提示词（skills-store.ts），不放进模型可读的文件范围。
    const { text: userSkillPrompt } = createSkillsStore(dirs.skillsDir).buildPrompt();
    const plugins = await this.pluginExtensions();
    const pluginTools = new Set(plugins.allowedTools);
    // 会话编号要等会话建好才知道；检索只会在会话运行时发生，那时已经填上了。
    const sessionRef = { id: "" };
    const { db } = this.options;
    const legal = createLegalTools({
      erf: this.options.erf,
      reportsDir: dirs.reportsDir,
      now: this.options.now,
      onSearch: db ? (search) => (sessionRef.id ? recordSessionSearch(db, user.userId, sessionRef.id, search) : null) : undefined,
    });
    const { pkulaw } = this.options;
    const statuteTools = pkulaw ? createStatuteTools({ pkulaw, state: legal.state }) : [];
    const mainTools: string[] = [...FILE_TOOL_NAMES, ...LEGAL_TOOL_NAMES, ...(pkulaw ? STATUTE_TOOL_NAMES : [])];
    const loader = await createLoader({
      cwd: dirs.workspaceDir,
      agentDir: dirs.agentDir,
      systemPrompt: this.systemPrompt,
      now,
      skillDirs: [this.skillDir, ...(plugins.skillPaths ?? [])],
      promptDirs: [path.join(agentRoot, "prompts"), ...(plugins.promptPaths ?? [])],
      themePaths: plugins.themePaths,
      extensionPaths: plugins.extensionPaths,
      userSkillPrompt: userSkillPrompt || undefined,
      extensions: [{ name: "lcr-guard", factory: createGuardExtension(mainTools, pluginTools) }, ...plugins.inline],
    });
    const blockedTools = new Set<string>(["bash", "powershell", "exec", "shell", ...mainTools]);
    for (const extension of loader.getExtensions().extensions) {
      for (const name of extension.tools.keys()) {
        if (extension.path === "lcr-guard") continue;
        if (blockedTools.has(name)) extension.tools.delete(name);
        else pluginTools.add(name);
      }
    }
    // 读：服务端的技能目录和自己的工作目录；写：只有 reports/。
    // 用户技能目录不在其中——技能是提示词，且和密钥同级保护，模型不直接读。
    const guard = new PathGuard({ read: [this.skillDir, dirs.workspaceDir], write: [dirs.reportsDir] });
    const { defaults } = this.catalog;
    const { session: inner } = await createAgentSession({
      cwd: dirs.workspaceDir,
      agentDir: dirs.agentDir,
      modelRuntime: user.runtime,
      ...(model ? { model } : {}),
      // Pi 只激活 tools 里点名的工具；插件工具要一并列入，否则会被整体丢弃。
      tools: [...new Set([...mainTools, ...pluginTools])],
      customTools: [...createFileTools(dirs.workspaceDir, guard), ...legal.tools, ...statuteTools],
      resourceLoader: loader,
      sessionManager,
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: true },
        ...(defaults.provider && user.isUsable(defaults.provider, defaults.model)
          ? { defaultProvider: defaults.provider, defaultModel: defaults.model }
          : {}),
        defaultThinkingLevel: defaults.thinkingLevel as never,
      }),
    });
    inner.agent.streamFunction = withToolArgumentRepair(inner.agent.streamFunction);
    const live = new LiveSession({
      user,
      inner,
      idleMs: this.options.idleMs ?? DEFAULT_IDLE_MS,
      stallMs: this.options.stallMs ?? DEFAULT_STALL_MS,
      maxRunMs: this.options.maxRunMs ?? DEFAULT_MAX_RUN_MS,
      onIdle: (session) => void this.dispose(session),
      auditSink: this.options.auditStore
        ? this.options.auditStore.createRecorder({
            userId: user.userId,
            sessionId: inner.sessionId,
            workspaceDir: dirs.workspaceDir,
            intakeDir: dirs.intakeDir,
            staticDirs: [this.skillDir],
          })
        : undefined,
    });
    this.sessions.set(live.id, live);
    sessionRef.id = live.id;
    this.legalStates.set(live.id, legal.state);
    if (this.options.db) restoreLegalContext(this.options.db, user.userId, live.id, legal.state);
    live.startAudit();
    // 会话先登记再绑定扩展：session_start 里的提问不会卡住会话创建。
    live.beginExtensionBinding();
    return live;
  }

  private async dispose(session: LiveSession): Promise<void> {
    if (this.sessions.get(session.id) === session) {
      this.sessions.delete(session.id);
      this.legalStates.delete(session.id);
    }
    await session.destroy();
  }

  /** 把对话关联到当前用户自己的一次检索（和可选的案例）；换了检索就是一次新的绑定。 */
  bindLegalContext(userId: string, session: LiveSession, context: LegalChatContext, rejectPrompt = false): void {
    const state = this.legalStates.get(session.id);
    const { db } = this.options;
    if (!state || !db) throw new AuthFailure(404, "legal_history_not_found", undefined, rejectPrompt ? { accepted: false } : undefined);
    bindLegalContext(db, userId, session.id, state, context, rejectPrompt ? { accepted: false } : undefined);
  }

  /** 删除会话文件前先停掉正在运行的会话。 */
  async close(userId: string, sessionId: string): Promise<void> {
    const session = this.live(userId, sessionId);
    if (session) await this.dispose(session);
  }

  async disposeAll(): Promise<void> {
    await Promise.allSettled([...this.sessions.values()].map((session) => this.dispose(session)));
  }
}
