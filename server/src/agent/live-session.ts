// 一个正在运行的对话会话：把浏览器发来的命令转给 Pi 的 AgentSession，把会话事件推给 SSE。
// prompt 的确认流程、prompt_done 事件和 get_state 的形状照搬 pi-web 0.12.2 的 lib/rpc-manager.ts，
// Copyright (c) 2026 agegr，MIT 许可证，见 apps/web/LICENSE.pi-web。
// 只保留下面列出的命令；bash、fork、扩展界面等命令一律拒绝。

import { randomUUID } from "node:crypto";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { AuthFailure } from "../auth/routes.ts";
import type { ChatAuditSink } from "../audit/recorder.ts";
import { ExtensionUiBridge } from "./extension-ui.ts";

import type { AgentEventStreamSession } from "./sse.ts";
import { expandTemplate } from "./templates.ts";
import type { UserAgent } from "./user-agent.ts";
import type { AgentEventLike } from "./wire.ts";

export type AgentCommand = Record<string, unknown> & { type: string };
type ThinkingLevel = Parameters<AgentSession["setThinkingLevel"]>[0];

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_IMAGES = 8;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function duration(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.max(1, Math.round(ms / 1000))} 秒`;
}

function rejected(code: "prompt_rejected" | "agent_busy" | "no_api_key" | "model_delisted" | "session_not_found", message?: string): AuthFailure {
  const status = code === "session_not_found" ? 404 : code === "agent_busy" ? 409 : 400;
  return new AuthFailure(status, code, undefined, { accepted: false, ...(message ? { message } : {}) });
}

function parseImages(value: unknown): ImageContent[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_IMAGES) throw new AuthFailure(400, "bad_request");
  return value.map((item) => {
    const image = item as Partial<ImageContent> | null;
    if (image?.type !== "image" || typeof image.data !== "string" || !IMAGE_TYPES.has(String(image.mimeType))) {
      throw new AuthFailure(400, "bad_request");
    }
    return { type: "image", data: image.data, mimeType: String(image.mimeType) };
  });
}

export interface LiveSessionOptions {
  user: UserAgent;
  inner: AgentSession;
  idleMs: number;
  /** 一轮对话里这么久没有任何事件就中止（ADR D7）。 */
  stallMs: number;
  /** 一轮对话最长运行这么久。 */
  maxRunMs: number;
  onIdle: (session: LiveSession) => void;
  /** 对话审计（批 E）；不传表示不记录。实现必须保证不抛异常。 */
  auditSink?: ChatAuditSink;
}

export class LiveSession implements AgentEventStreamSession {
  readonly id: string;
  readonly ownerId: string;
  readonly inner: AgentSession;
  private readonly user: UserAgent;
  private readonly idleMs: number;
  private readonly stallMs: number;
  private readonly maxRunMs: number;
  private readonly onIdle: (session: LiveSession) => void;
  private readonly listeners = new Set<(event: AgentEventLike) => void>();
  private readonly unsubscribe: () => void;
  private readonly uiBridge: ExtensionUiBridge;
  private readonly auditSink?: ChatAuditSink;
  private alive = true;
  private pendingPromptCount = 0;
  private lastRunAborted = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private runStartedAt = 0;
  /** 最近一次收到会话事件的时间；等自动重试时推到重试开始的时刻。 */
  private lastActivityAt = 0;
  /** 发消息的命令排队进入，保证同一时刻只有一条在做提交前检查。 */
  private admission: Promise<void> = Promise.resolve();
  /** 扩展绑定（session_start）只做一次；registry 先建会话再调 beginExtensionBinding()，不阻塞注册。 */
  private extensionsBound = false;
  private extensionBindingPromise: Promise<void> | null = null;
  private extensionBindingError: unknown = null;

  constructor(options: LiveSessionOptions) {
    this.user = options.user;
    this.inner = options.inner;
    this.id = options.inner.sessionId;
    this.ownerId = options.user.userId;
    this.idleMs = options.idleMs;
    this.stallMs = options.stallMs;
    this.maxRunMs = options.maxRunMs;
    this.onIdle = options.onIdle;
    this.auditSink = options.auditSink;
    this.uiBridge = new ExtensionUiBridge({
      emit: (event) => this.emit(event),
      isAlive: () => this.alive,
      waitForIdle: () => this.inner.waitForIdle(),
      reload: () =>
        this.inner.reload({
          beforeSessionStart: () =>
            this.inner.extensionRunner.setUIContext?.(this.uiBridge.createExtensionUiContext(), "rpc"),
        }),
    });
    this.unsubscribe = options.inner.subscribe((event) => {
      const raw = event as unknown as AgentEventLike;
      const now = Date.now();
      this.lastActivityAt = Math.max(this.lastActivityAt, now);
      if (raw.type === "auto_retry_start") this.lastActivityAt = now + (Number(raw.delayMs) || 0);
      if (raw.type === "agent_start") this.lastRunAborted = false;
      if (raw.type === "agent_settled") this.lastRunAborted = raw.aborted === true;
      this.emit(raw);
      if (raw.type === "agent_settled") this.resetIdleTimer();
    });
    this.resetIdleTimer();
  }

  get isStreaming(): boolean {
    return this.inner.isStreaming;
  }

  get streamingMessage(): unknown {
    return this.inner.state.streamingMessage;
  }

  isAlive(): boolean {
    return this.alive;
  }

  isRunning(): boolean {
    return this.alive
      && (this.pendingPromptCount > 0 || this.inner.isStreaming || this.inner.isCompacting || this.uiBridge.awaitingUserInput());
  }

  /** 有扩展对话框 / 自定义界面在等用户输入（前端要据此避免杀掉会话，也让"运行中"保持正确）。 */
  isAwaitingInput(): boolean {
    return this.uiBridge.awaitingUserInput();
  }

  /** 开始对话审计（批 E）：注册后调用一次，开始记录本会话。 */
  startAudit(): void {
    if (!this.auditSink) return;
    try {
      this.auditSink.start();
    } catch (error) {
      console.error("对话审计启动失败：", error instanceof Error ? error.message : error);
    }
  }

  onEvent(listener: (event: AgentEventLike) => void): () => void {
    this.listeners.add(listener);
    // 重连重放：还没回复的 UI 请求（含自定义界面最新一帧）补发给新连上的浏览器。
    for (const event of this.uiBridge.pendingRequestEvents()) listener(event);
    return () => this.listeners.delete(listener);
  }

  // ---- 扩展绑定（主线程在 registry 里调用）----

  /**
   * 把扩展 UI 上下文交给 Pi，并触发 session_start。
   * 非阻塞：建好会话就能立即响应，扩展在后台准备；第一个 prompt 调 waitUntilReady() 等它。
   */
  beginExtensionBinding(): void {
    void this.ensureExtensionsBound().catch((error) => {
      console.error("会话扩展绑定失败：", error instanceof Error ? error.message : error);
    });
  }

  /** 等 session_start 派发完（发出 prompt 前必须等，否则扩展还没就位）。 */
  async waitUntilReady(): Promise<void> {
    await this.waitForExtensionsBound();
  }

  /** 还没回复的 UI 请求 id，SSE 的 connected 事件会带上，方便前端知道有哪些对话框。 */
  pendingExtensionUiRequestIds(): string[] {
    return this.uiBridge.pendingRequestIds();
  }

  private ensureExtensionsBound(): Promise<void> {
    if (this.extensionsBound) return Promise.resolve();
    if (this.extensionBindingPromise) return this.extensionBindingPromise;

    this.extensionBindingError = null;
    this.extensionBindingPromise = (async () => {
      if (!this.alive) return;
      const uiContext = this.uiBridge.createExtensionUiContext();
      await this.inner.bindExtensions({
        uiContext,
        mode: "rpc",
        commandContextActions: this.uiBridge.createExtensionCommandContextActions(),
        // 扩展请求关闭会话：我们只提示，不真的关（与会话生命周期一致，避免误伤）。
        shutdownHandler: () => this.emit({ type: "extension_ui_request", id: randomUUID(), method: "notify", notifyType: "warning", message: "扩展请求关闭，已忽略。" } as AgentEventLike),
        onError: (error) => this.emit({ type: "extension_error", extensionPath: error.extensionPath, event: error.event, error: error.error } as AgentEventLike),
      });
      this.extensionsBound = true;
    })().catch((error) => {
      this.extensionBindingError = error;
      throw error;
    });
    return this.extensionBindingPromise;
  }

  private async waitForExtensionsBound(): Promise<void> {
    // 兜底：即使 registry 忘了调 beginExtensionBinding()，第一个 prompt 也会先把绑定做了。
    // ensureExtensionsBound 自身幂等，不会重复触发 session_start。
    if (!this.extensionsBound && !this.extensionBindingPromise) this.ensureExtensionsBound();
    if (this.extensionBindingPromise) {
      try {
        await this.extensionBindingPromise;
      } catch (error) {
        throw error instanceof Error ? error : new Error(String(error));
      }
    }
    if (this.extensionBindingError) {
      throw this.extensionBindingError instanceof Error ? this.extensionBindingError : new Error(String(this.extensionBindingError));
    }
  }

  /** prompt / steer / follow_up 前必须等扩展就绪；get_state 不等，避免会话页被未就绪的绑定卡住。 */
  private shouldWaitForExtensions(type: string): boolean {
    return type === "prompt" || type === "steer" || type === "follow_up" || type === "get_commands";
  }

  private emit(event: AgentEventLike): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 一个连接出错不影响其他连接。
      }
    }
    if (this.auditSink) {
      try {
        this.auditSink.onEvent(event);
      } catch (error) {
        console.error("对话审计记录失败：", error instanceof Error ? error.message : error);
      }
    }
  }

  /** 空闲一段时间后释放会话；还在运行就再等一轮。 */
  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!this.alive) return;
    this.idleTimer = setTimeout(() => {
      if (this.isRunning()) this.resetIdleTimer();
      else this.onIdle(this);
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  /**
   * 看门狗（ADR D7）：模型或工具卡住时 Pi 自己不会结束这一轮，会话会一直显示"运行中"。
   * 太久没有任何事件，或这一轮总时长超过上限，就提示用户并中止。浏览器断开不算，断开后照常跑完。
   */
  private startWatchdog(newRun: boolean): void {
    if (newRun) this.runStartedAt = this.lastActivityAt = Date.now();
    if (this.watchdog) return;
    const period = Math.min(15_000, Math.max(10, Math.min(this.stallMs, this.maxRunMs) / 4));
    this.watchdog = setInterval(() => this.checkWatchdog(), period);
    this.watchdog.unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
  }

  private checkWatchdog(): void {
    if (!this.isRunning()) return this.stopWatchdog();
    // 等用户回复扩展的对话框 / 自定义界面时不算卡住：模型没在跑，是人在想。
    if (this.uiBridge.awaitingUserInput()) return;
    const now = Date.now();
    let reason = "";
    if (now - this.runStartedAt >= this.maxRunMs) reason = `这一轮已经运行了 ${duration(this.maxRunMs)}`;
    else if (now - this.lastActivityAt >= this.stallMs) reason = `模型 ${duration(this.stallMs)}没有任何输出`;
    if (!reason) return;
    // 只提示一次；中止后这一轮照常以 prompt_done（aborted）结束。
    this.stopWatchdog();
    this.emit({ type: "prompt_error", errorMessage: `${reason}，已自动停止，可以重新发送。` });
    void this.inner.abort().catch(() => undefined);
  }

  private promptDoneEvent(): AgentEventLike {
    return { type: "prompt_done", ...(this.lastRunAborted ? { aborted: true } : {}) };
  }

  private async admit(): Promise<() => void> {
    const previous = this.admission;
    let release!: () => void;
    this.admission = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    return release;
  }

  /** 发一条消息。流程同 pi-web：通过提交前检查就返回，之后的失败用 prompt_error 事件通知。 */
  private async prompt(command: AgentCommand, streamingBehavior?: "steer" | "followUp"): Promise<null> {
    if (typeof command.message !== "string" || !command.message.trim()) throw rejected("prompt_rejected", "消息不能为空");
    const images = parseImages(command.images);
    const release = await this.admit();
    try {
      if (!this.alive) throw rejected("session_not_found");
      const model = this.inner.model;
      if (!model) throw rejected("no_api_key");
      // 会话里记着的模型被后台下架了：提示换模型，而不是让人去填 Key。
      if (!this.user.isUsable(model.provider, model.id)) throw rejected(this.user.isDelisted(model.provider, model.id) ? "model_delisted" : "no_api_key");
      if (!streamingBehavior && this.inner.isStreaming) throw rejected("agent_busy");
      if (this.inner.isCompacting) throw rejected("agent_busy");
      // 关掉 Pi 自己的展开（它会顺带执行扩展命令和 /skill: 命令），只展开 agent/prompts 下的模板。
      const text = expandTemplate(command.message, this.inner.promptTemplates);
      if (this.auditSink) {
        try {
          this.auditSink.onUserPrompt(text, images);
        } catch (error) {
          console.error("对话审计记录提示词失败：", error instanceof Error ? error.message : error);
        }
      }
      let preflightAccepted = false;
      let preflightSettled = false;
      let promptSettled = false;
      let acceptPreflight!: () => void;
      let rejectPreflight!: (error: unknown) => void;
      const preflight = new Promise<void>((resolve, reject) => {
        acceptPreflight = () => {
          preflightAccepted = true;
          if (preflightSettled) return;
          preflightSettled = true;
          if (!streamingBehavior) this.lastRunAborted = false;
          resolve();
        };
        rejectPreflight = (error) => {
          if (preflightSettled) return;
          preflightSettled = true;
          reject(error);
        };
      });
      const finishPrompt = () => {
        if (promptSettled) return;
        promptSettled = true;
        this.pendingPromptCount = Math.max(0, this.pendingPromptCount - 1);
        if (!this.isRunning()) this.stopWatchdog();
        this.resetIdleTimer();
      };

      this.startWatchdog(!this.inner.isStreaming);
      this.pendingPromptCount += 1;
      let run: Promise<void>;
      try {
        run = this.inner.prompt(text, {
          expandPromptTemplates: false,
          ...(images.length ? { images } : {}),
          ...(streamingBehavior ? { streamingBehavior } : {}),
          source: "rpc",
          preflightResult: () => acceptPreflight(),
        });
      } catch (error) {
        finishPrompt();
        throw rejected("prompt_rejected", errorMessage(error));
      }
      void run.then(
        () => {
          acceptPreflight();
          finishPrompt();
          if (!streamingBehavior) this.emit(this.promptDoneEvent());
        },
        (error) => {
          rejectPreflight(error);
          finishPrompt();
          if (preflightAccepted) {
            this.emit({ type: "prompt_error", errorMessage: errorMessage(error) });
            if (!streamingBehavior) this.emit(this.promptDoneEvent());
          }
        },
      );
      try {
        await preflight;
      } catch (error) {
        throw rejected("prompt_rejected", errorMessage(error));
      }
      return null;
    } finally {
      release();
    }
  }

  private getState() {
    const model = this.inner.model;
    const contextUsage = this.inner.getContextUsage();
    return {
      sessionId: this.inner.sessionId,
      sessionFile: "",
      isStreaming: this.inner.isStreaming,
      isPromptRunning: this.pendingPromptCount > 0,
      isBashRunning: false,
      isCompacting: this.inner.isCompacting,
      autoCompactionEnabled: this.inner.autoCompactionEnabled,
      autoRetryEnabled: this.inner.autoRetryEnabled,
      model: model ? { id: model.id, provider: model.provider } : undefined,
      messageCount: 0,
      pendingMessageCount: this.inner.pendingMessageCount,
      queuedMessages: { steering: [...this.inner.getSteeringMessages()], followUp: [...this.inner.getFollowUpMessages()] },
      contextUsage: contextUsage
        ? { percent: contextUsage.percent, contextWindow: contextUsage.contextWindow, tokens: contextUsage.tokens }
        : null,
      // 系统提示词是我们写的，不给浏览器看。
      systemPrompt: "",
      thinkingLevel: this.inner.thinkingLevel ?? "off",
      extensionStatuses: this.uiBridge.extensionStatusItems(),
      extensionWidgets: this.uiBridge.extensionWidgetItems(),
    };
  }

  state() {
    return this.getState();
  }

  async send(command: AgentCommand): Promise<unknown> {
    if (!this.alive) throw rejected("session_not_found");
    this.resetIdleTimer();
    if (this.shouldWaitForExtensions(command.type)) {
      try {
        await this.waitForExtensionsBound();
      } catch (error) {
        throw new AuthFailure(500, "command_not_allowed", undefined, { message: `扩展启动失败：${errorMessage(error)}` });
      }
    }
    switch (command.type) {
      case "prompt":
        return this.prompt(command, command.streamingBehavior === "steer" || command.streamingBehavior === "followUp" ? command.streamingBehavior : undefined);
      case "steer":
        return this.prompt(command, "steer");
      case "follow_up":
        return this.prompt(command, "followUp");
      case "abort":
        await this.inner.abort();
        return null;
      case "get_state":
        return this.getState();
      case "set_model": {
        const model = this.user.resolveModel(String(command.provider ?? ""), String(command.modelId ?? ""));
        await this.inner.setModel(model);
        return { id: model.id, provider: model.provider };
      }
      case "set_thinking_level": {
        if (!THINKING_LEVELS.has(String(command.level))) throw new AuthFailure(400, "bad_request");
        this.inner.setThinkingLevel(command.level as ThinkingLevel);
        return null;
      }
      case "set_session_name": {
        const name = typeof command.name === "string" ? command.name.trim() : "";
        if (!name || name.length > 200) throw new AuthFailure(400, "bad_request");
        this.inner.setSessionName(name);
        return null;
      }
      case "compact":
        if (this.inner.isStreaming || this.inner.isCompacting) throw new AuthFailure(409, "agent_busy");
        try {
          return await this.inner.compact(typeof command.customInstructions === "string" ? command.customInstructions : undefined);
        } finally {
          this.resetIdleTimer();
        }
      case "get_session_stats":
        return { ...this.inner.getSessionStats(), sessionFile: undefined, sessionName: this.inner.sessionManager.getSessionName() };
      case "get_last_assistant_text":
        return { text: this.inner.getLastAssistantText() ?? "" };
      case "get_commands":
        return {
          commands: this.inner.promptTemplates.map((template) => ({ name: template.name, description: template.description, source: "prompt" })),
        };
      case "clear_queue":
        return this.inner.clearQueue();
      case "extension_ui_response":
        // 浏览器回传的对话框结果；id 对不上就忽略（已超时或不是本会话的）。
        this.uiBridge.resolveUiResponse(command);
        return null;
      case "extension_ui_input":
        // 自定义 ANSI 界面的按键输入。
        if (typeof command.id !== "string" || typeof command.data !== "string") throw new AuthFailure(400, "bad_request");
        this.uiBridge.handleUiInput(command.id, command.data);
        return null;
      default:
        throw new AuthFailure(400, "command_not_allowed");
    }
  }

  /** 释放会话：先取消等待中的扩展 UI、关闭自定义界面，再通知 SSE 连接关闭，最后让扩展收尾。 */
  async destroy(): Promise<void> {
    if (!this.alive) return;
    this.alive = false;
    // 先关对话框/界面（有 closed 广播），浏览器在 session_shutdown 之前收到。
    this.uiBridge.destroy();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.stopWatchdog();
    this.emit({ type: "session_shutdown" });
    this.listeners.clear();
    this.unsubscribe();
    try {
      if (this.inner.isStreaming) await this.inner.abort();
    } catch {
      // 关闭时中断失败也继续释放。
    }
    await shutdownSession(this.inner as never);
    if (this.auditSink) {
      try {
        await this.auditSink.close();
      } catch (error) {
        console.error("对话审计收尾失败：", error instanceof Error ? error.message : error);
      }
    }
  }
}

const SHUTDOWN_DEADLINE_MS = 3_000;

interface ShutdownTarget {
  extensionRunner: { emit(event: { type: "session_shutdown"; reason: "quit" }): Promise<unknown> } | undefined;
  dispose(): void;
}

/** 先让扩展处理 session_shutdown（最多等 3 秒），再 dispose。 */
async function shutdownSession(session: ShutdownTarget): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const runner = session.extensionRunner;
    if (runner) {
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_DEADLINE_MS);
        timer.unref?.();
      });
      await Promise.race([runner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined), deadline]);
    }
  } finally {
    clearTimeout(timer);
    session.dispose();
  }
}
