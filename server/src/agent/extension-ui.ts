// 扩展 UI 桥（交互桥）：把 Pi 扩展要的 select/confirm/input/editor/notify/status/widget/
// 自定义 ANSI 界面原样转成 extension_ui_request 事件推给浏览器，把浏览器的
// extension_ui_response / extension_ui_input 回传给扩展。
// 照搬 pi-web 0.12.2 的 lib/rpc-manager.ts 相关部分和 lib/custom-ui-terminal.ts，
// Copyright (c) 2026 agegr，MIT 许可证，见 apps/web/LICENSE.pi-web。
// 与 pi-web 的差别：
//   - 超时的请求会补发一条 { method: "custom", lines: [], closed: true } 关闭广播，
//     否则标签页在后台时对话框会一直挂着（原版没有这条广播）。
//   - navigateTree / newSession / fork / switchSession 一律返回 cancelled（没有树形视图）。
//   - 不用 exactSystemPrompt / project trust / agent run 完成的浏览器通知。

import { randomUUID } from "node:crypto";
import { Theme, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import type { ExtensionUiRequest, ExtensionUiResponse } from "@lcr/shared";
import type { AgentEventLike } from "./wire.ts";

// ---- 无界面的自定义 UI 终端（原 lib/custom-ui-terminal.ts）----

export const DEFAULT_CUSTOM_UI_COLUMNS = 92;
export const DEFAULT_CUSTOM_UI_ROWS = 40;

export interface HeadlessCustomUiTerminal {
  readonly columns: number;
  readonly rows: number;
  readonly kittyProtocolActive: false;
}

export interface HeadlessCustomUiTui {
  readonly terminal: HeadlessCustomUiTerminal;
  requestRender(force?: boolean): void;
}

export function createHeadlessCustomUiTui(
  requestRender: (force?: boolean) => void,
  columns = DEFAULT_CUSTOM_UI_COLUMNS,
  rows = DEFAULT_CUSTOM_UI_ROWS,
): HeadlessCustomUiTui {
  const terminal = Object.freeze({ columns, rows, kittyProtocolActive: false as const });
  return Object.freeze({ terminal, requestRender });
}

// 扩展需要一个完整的 Theme，而浏览器界面自己管样式，所以给一个不产生任何 ANSI 的纯文本主题。
class PlainTextTheme extends Theme {
  constructor() {
    // pi 1.3.0 的 Theme 会校验带 fallback 描述符的 token（theme-tokens.js）：scrollbarTrack→muted、
    // scrollbarThumb/ searchMatchText→text、searchMatchBg→selectedBg、thinkingMax→thinkingXhigh。
    // 缺任何一个都会在构造时抛 "unresolved fallback"，所以把用到的都显式给成 ""（终端默认色）。
    super(
      { text: "", muted: "", thinkingXhigh: "", searchMatchText: "" } as ConstructorParameters<typeof Theme>[0],
      { selectedBg: "" } as ConstructorParameters<typeof Theme>[1],
      "truecolor",
    );
  }

  override fg(...[, text]: Parameters<Theme["fg"]>): string { return text; }
  override bg(...[, text]: Parameters<Theme["bg"]>): string { return text; }
  override bold(text: string): string { return text; }
  override italic(text: string): string { return text; }
  override underline(text: string): string { return text; }
  override inverse(text: string): string { return text; }
  override strikethrough(text: string): string { return text; }
  override getFgAnsi(): string { return ""; }
  override getBgAnsi(): string { return ""; }
  override getThinkingBorderColor(): (text: string) => string { return (text) => text; }
  override getBashModeBorderColor(): (text: string) => string { return (text) => text; }
}

const PLAIN_TEXT_THEME = new PlainTextTheme();
const CUSTOM_UI_KEYBINDINGS = new KeybindingsManager(TUI_KEYBINDINGS);

// ---- 桥内部类型 ----

type PendingUiResponse = {
  resolve: (response: ExtensionUiResponse) => void;
  cancel: () => void;
};

type CustomUiComponent = {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
};

type ExtensionWidgetComponent = {
  render: (width: number) => unknown;
  dispose?: () => void;
};

type ExtensionWidgetFactory = (tui: HeadlessCustomUiTui, theme: Theme) => unknown;

type ActiveExtensionWidget = {
  key: string;
  component: ExtensionWidgetComponent;
  placement: "aboveEditor" | "belowEditor";
  generation: number;
  /** 上一次替换/清除已经广播过，这次错误不再重复发清除。 */
  clearEmitted: boolean;
  rendered: boolean;
};

type ActiveCustomUi = {
  component: CustomUiComponent;
  width: number;
  resolve: (value: unknown) => void;
  settled: boolean;
};

type ExtensionUiRequestBody = Record<string, unknown> & {
  method: ExtensionUiRequest["method"];
  timeout?: number;
  expiresAt?: number;
};

export interface ExtensionUiBridgeOptions {
  /** 把事件发给当前所有 SSE 连接。 */
  emit: (event: AgentEventLike) => void;
  /** 会话还活着吗（destroy 之后扩展的请求直接忽略）。 */
  isAlive: () => boolean;
  /** 等当前这一轮跑完（commandContextActions.waitForIdle 用）。 */
  waitForIdle: () => Promise<void>;
  /** 重载会话（commandContextActions.reload 用）；LiveSession 负责在重载前后保持 UI 上下文。 */
  reload: () => Promise<void>;
}

/**
 * 扩展 UI 的登记处：按 id 记住待回复的请求、正在运行的自定义 UI 和组件化 widget。
 * 由 LiveSession 组合（见 live-session.ts）；LiveSession 的 onEvent 负责把
 * pendingRequestEvents() 重放给后连上的 SSE，让断线重连后对话框还在。
 */
export class ExtensionUiBridge {
  private readonly pendingUiResponses = new Map<string, PendingUiResponse>();
  private readonly pendingUiRequests = new Map<string, AgentEventLike>();
  private readonly activeCustomUis = new Map<string, ActiveCustomUi>();
  private readonly extensionStatuses = new Map<string, string>();
  private readonly extensionWidgets = new Map<string, { key: string; lines: string[]; placement: "aboveEditor" | "belowEditor" }>();
  private readonly activeExtensionWidgets = new Map<string, ActiveExtensionWidget>();
  private readonly extensionWidgetGenerations = new Map<string, number>();
  private extensionWidgetsResetting = false;
  private readonly emit: (event: AgentEventLike) => void;
  private readonly isAlive: () => boolean;
  private readonly waitForIdle: () => Promise<void>;
  private readonly reload: () => Promise<void>;

  constructor(options: ExtensionUiBridgeOptions) {
    this.emit = options.emit;
    this.isAlive = options.isAlive;
    this.waitForIdle = options.waitForIdle;
    this.reload = options.reload;
  }

  /** 重连重放：还没有被回复的 UI 请求（以及正在显示的自定义 UI 的最新一帧）。 */
  pendingRequestEvents(): AgentEventLike[] {
    return [...this.pendingUiRequests.values()];
  }

  /** 正在等浏览器回复的 UI 请求 id（select/confirm/input/editor/custom 才算，notify 等不等）。 */
  pendingRequestIds(): string[] {
    return [...this.pendingUiRequests.keys()];
  }

  /** 有阻塞的对话框或自定义界面在等用户输入时，看门狗和空闲计时器都要让路。 */
  awaitingUserInput(): boolean {
    return this.pendingUiResponses.size > 0 || this.activeCustomUis.size > 0;
  }

  /** 浏览器回传的交互结果。id 对不上就忽略（别的会话或已超时的请求）。 */
  resolveUiResponse(response: Record<string, unknown>): void {
    if (typeof response.id !== "string") return;
    const pending = this.pendingUiResponses.get(response.id);
    if (!pending) return;
    if (response.value !== undefined) pending.resolve({ type: "extension_ui_response", id: response.id, value: String(response.value) });
    else if (response.confirmed !== undefined) pending.resolve({ type: "extension_ui_response", id: response.id, confirmed: response.confirmed === true });
    else if (response.cancelled !== undefined) pending.resolve({ type: "extension_ui_response", id: response.id, cancelled: true });
    else pending.cancel();
  }

  /** 浏览器给自定义 ANSI 界面的按键输入。 */
  handleUiInput(id: string, data: string): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || typeof data !== "string") return;
    try {
      custom.component.handleInput?.(data);
      if (this.activeCustomUis.has(id)) this.emitCustomUiRender(id, custom);
    } catch (error) {
      this.closeCustomUi(id, undefined);
      this.emit({
        type: "extension_error",
        extensionPath: `custom-ui:${id}`,
        event: "custom_ui_input",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 扩展收尾 / 会话销毁：取消所有等待中的请求、关掉自定义界面、清空组件 widget。 */
  destroy(): void {
    for (const pending of this.pendingUiResponses.values()) pending.cancel();
    for (const id of Array.from(this.activeCustomUis.keys())) this.closeCustomUi(id, undefined);
    this.pendingUiResponses.clear();
    this.pendingUiRequests.clear();
    this.clearExtensionWidgets(false);
  }

  // ---- 待回复请求 ----

  private requestExtensionUi<T>(
    request: ExtensionUiRequestBody,
    defaultValue: T,
    parseResponse: (response: ExtensionUiResponse) => T,
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.resolve(defaultValue);

    const id = randomUUID();
    const fullRequest: ExtensionUiRequest = {
      type: "extension_ui_request",
      id,
      ...request,
      ...(timeout ? { timeout, expiresAt: Date.now() + timeout } : {}),
    } as ExtensionUiRequest;

    return new Promise((resolve) => {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        signal?.removeEventListener("abort", onAbort);
        this.pendingUiRequests.delete(id);
        this.pendingUiResponses.delete(id);
      };
      const settle = (value: T) => {
        cleanup();
        resolve(value);
      };
      const onAbort = () => settle(defaultValue);

      if (timeout) {
        timeoutId = setTimeout(() => {
          settle(defaultValue);
          // 补一条关闭广播：浏览器（特别是后台标签页）可能没来得及自己关掉对话框。
          this.emit({ type: "extension_ui_request", id, method: "custom", lines: [], closed: true } as AgentEventLike);
        }, timeout);
        timeoutId.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pendingUiRequests.set(id, fullRequest as unknown as AgentEventLike);
      this.pendingUiResponses.set(id, {
        resolve: (response) => settle(parseResponse(response)),
        cancel: () => settle(defaultValue),
      });
      this.emit(fullRequest as unknown as AgentEventLike);
    });
  }

  // ---- 自定义 ANSI 界面 ----

  private getCustomUiWidth(options: unknown): number {
    if (!options || typeof options !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const overlayOptions = (options as { overlayOptions?: unknown }).overlayOptions;
    const resolved = typeof overlayOptions === "function" ? overlayOptions() : overlayOptions;
    if (!resolved || typeof resolved !== "object") return DEFAULT_CUSTOM_UI_COLUMNS;
    const width = (resolved as { width?: unknown }).width;
    return typeof width === "number" && Number.isFinite(width)
      ? Math.max(40, Math.min(140, Math.round(width)))
      : DEFAULT_CUSTOM_UI_COLUMNS;
  }

  private emitCustomUiRender(id: string, custom: ActiveCustomUi): void {
    let lines: string[];
    try {
      lines = custom.component.render(custom.width);
    } catch (error) {
      lines = [`Extension custom UI render failed: ${error instanceof Error ? error.message : String(error)}`];
    }
    const event = { type: "extension_ui_request", id, method: "custom", lines } as AgentEventLike;
    this.pendingUiRequests.set(id, event);
    this.emit(event);
  }

  private closeCustomUi(id: string, value: unknown): void {
    const custom = this.activeCustomUis.get(id);
    if (!custom || custom.settled) return;
    custom.settled = true;
    this.activeCustomUis.delete(id);
    this.pendingUiRequests.delete(id);
    try {
      custom.component.dispose?.();
    } catch {
      // 组件释放失败不影响关闭。
    }
    this.emit({ type: "extension_ui_request", id, method: "custom", lines: [], closed: true } as AgentEventLike);
    custom.resolve(value);
  }

  private requestExtensionCustomUi<T>(factory: unknown, options?: unknown): Promise<T> {
    if (typeof factory !== "function") return Promise.resolve(undefined as T);

    const id = randomUUID();
    const width = this.getCustomUiWidth(options);

    return new Promise<T>((resolve) => {
      let completed = false;
      const tui = createHeadlessCustomUiTui(
        () => {
          const custom = this.activeCustomUis.get(id);
          if (custom) this.emitCustomUiRender(id, custom);
        },
        width,
      );
      const finish = (value: T) => {
        if (completed) return;
        completed = true;
        resolve(value);
      };
      const done = (value: T) => {
        if (this.activeCustomUis.has(id)) this.closeCustomUi(id, value);
        else finish(value);
      };

      Promise.resolve()
        .then(() => (factory as (tui: HeadlessCustomUiTui, theme: Theme, keybindings: KeybindingsManager, done: (value: T) => void) => unknown)(tui, PLAIN_TEXT_THEME, CUSTOM_UI_KEYBINDINGS, done))
        .then((component) => {
          if (completed) {
            try {
              (component as CustomUiComponent | undefined)?.dispose?.();
            } catch {
              // 已经完成才来的组件直接释放。
            }
            return;
          }
          if (!component || typeof component !== "object" || typeof (component as CustomUiComponent).render !== "function") {
            finish(undefined as T);
            return;
          }
          const custom: ActiveCustomUi = {
            component: component as CustomUiComponent,
            width,
            resolve: (value) => finish(value as T),
            settled: false,
          };
          this.activeCustomUis.set(id, custom);
          this.emitCustomUiRender(id, custom);
        })
        .catch((error) => {
          if (completed) return;
          this.emit({
            type: "extension_error",
            extensionPath: `custom-ui:${id}`,
            event: "custom_ui",
            error: error instanceof Error ? error.message : String(error),
          });
          finish(undefined as T);
        });
    });
  }

  // ---- 组件化 widget ----

  private nextExtensionWidgetGeneration(key: string): number {
    const generation = (this.extensionWidgetGenerations.get(key) ?? 0) + 1;
    this.extensionWidgetGenerations.set(key, generation);
    return generation;
  }

  private disposeExtensionWidgetComponent(component: unknown): void {
    if (!component || (typeof component !== "object" && typeof component !== "function")) return;
    const dispose = (component as { dispose?: unknown }).dispose;
    if (typeof dispose !== "function") return;
    try {
      dispose.call(component);
    } catch {
      // 组件释放失败不影响清除。
    }
  }

  private emitExtensionWidgetClear(key: string): void {
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setWidget",
      widgetKey: key,
      widgetLines: undefined,
      widgetPlacement: undefined,
    } as AgentEventLike);
  }

  private clearExtensionWidget(key: string, emitClear = true): number {
    const generation = this.nextExtensionWidgetGeneration(key);
    const active = this.activeExtensionWidgets.get(key);
    this.activeExtensionWidgets.delete(key);
    this.extensionWidgets.delete(key);
    if (active) this.disposeExtensionWidgetComponent(active.component);
    if (this.extensionWidgetGenerations.get(key) !== generation) return generation;
    if (emitClear) this.emitExtensionWidgetClear(key);
    return generation;
  }

  private clearExtensionWidgets(emitClear: boolean): void {
    const keys = new Set([...this.extensionWidgets.keys(), ...this.activeExtensionWidgets.keys()]);
    for (const key of keys) this.clearExtensionWidget(key, emitClear);
  }

  /** 重启会话（reload）前调用：清掉组件 widget，等扩展重新注册。 */
  resetExtensionWidgetsForReload(): void {
    this.extensionWidgetsResetting = true;
    try {
      const factoryKeys = [...this.activeExtensionWidgets.keys()];
      for (const key of factoryKeys) this.clearExtensionWidget(key);
      this.extensionWidgets.clear();
    } finally {
      this.extensionWidgetsResetting = false;
    }
  }

  private emitExtensionWidgetError(key: string, error: unknown): void {
    this.emit({
      type: "extension_error",
      extensionPath: `extension-widget:${key}`,
      event: "setWidget",
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private failExtensionWidget(
    key: string,
    generation: number,
    error: unknown,
    clearEmitted: boolean,
    component?: unknown,
  ): void {
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.disposeExtensionWidgetComponent(component);
      return;
    }
    const active = this.activeExtensionWidgets.get(key);
    let shouldEmitClear = !clearEmitted;
    if (active?.generation === generation) {
      shouldEmitClear = active.rendered || !active.clearEmitted;
      this.activeExtensionWidgets.delete(key);
      this.disposeExtensionWidgetComponent(active.component);
    } else {
      this.disposeExtensionWidgetComponent(component);
    }
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.emitExtensionWidgetError(key, error);
      return;
    }
    this.extensionWidgets.delete(key);
    if (shouldEmitClear) this.emitExtensionWidgetClear(key);
    this.emitExtensionWidgetError(key, error);
  }

  private renderExtensionWidget(active: ActiveExtensionWidget): void {
    if (
      this.activeExtensionWidgets.get(active.key) !== active
      || this.extensionWidgetGenerations.get(active.key) !== active.generation
    ) return;

    let lines: unknown;
    try {
      lines = active.component.render(DEFAULT_CUSTOM_UI_COLUMNS);
    } catch (error) {
      this.failExtensionWidget(active.key, active.generation, error, active.clearEmitted);
      return;
    }
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === "string")) {
      this.failExtensionWidget(
        active.key,
        active.generation,
        new Error("Extension widget render must return string[]"),
        active.clearEmitted,
      );
      return;
    }
    if (
      this.activeExtensionWidgets.get(active.key) !== active
      || this.extensionWidgetGenerations.get(active.key) !== active.generation
    ) return;

    const widgetLines = lines as string[];
    this.extensionWidgets.set(active.key, { key: active.key, lines: widgetLines, placement: active.placement });
    active.rendered = true;
    this.emit({
      type: "extension_ui_request",
      id: randomUUID(),
      method: "setWidget",
      widgetKey: active.key,
      widgetLines,
      widgetPlacement: active.placement,
    } as AgentEventLike);
  }

  private setExtensionWidgetFactory(
    key: string,
    factory: ExtensionWidgetFactory,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void {
    const hadPrevious = this.extensionWidgets.has(key) || this.activeExtensionWidgets.has(key);
    const generation = this.clearExtensionWidget(key, hadPrevious);
    if (this.extensionWidgetGenerations.get(key) !== generation) return;
    const tui = createHeadlessCustomUiTui(() => {
      const active = this.activeExtensionWidgets.get(key);
      if (active?.generation === generation) this.renderExtensionWidget(active);
    }, DEFAULT_CUSTOM_UI_COLUMNS);

    let component: unknown;
    try {
      component = factory(tui, PLAIN_TEXT_THEME);
    } catch (error) {
      this.failExtensionWidget(key, generation, error, hadPrevious);
      return;
    }
    if (this.extensionWidgetGenerations.get(key) !== generation) {
      this.disposeExtensionWidgetComponent(component);
      return;
    }
    if (
      !component
      || (typeof component !== "object" && typeof component !== "function")
      || typeof (component as { render?: unknown }).render !== "function"
    ) {
      this.failExtensionWidget(
        key,
        generation,
        new Error("Extension widget factory must return a component with render(width)"),
        hadPrevious,
        component,
      );
      return;
    }

    const active: ActiveExtensionWidget = {
      key,
      component: component as ExtensionWidgetComponent,
      placement: options?.placement ?? "aboveEditor",
      generation,
      clearEmitted: hadPrevious,
      rendered: false,
    };
    this.activeExtensionWidgets.set(key, active);
    this.renderExtensionWidget(active);
  }

  // ---- 状态快照（get_state 用）----

  extensionStatusItems(): Array<{ key: string; text: string }> {
    return Array.from(this.extensionStatuses, ([key, text]) => ({ key, text }));
  }

  extensionWidgetItems(): Array<{ key: string; lines: string[]; placement: "aboveEditor" | "belowEditor" }> {
    return [...this.extensionWidgets.values()];
  }

  // ---- 给 bindExtensions 用的上下文 ----

  /** 扩展要的完整 UI 上下文；只有交互真正落在了浏览器，其余方法一律空转。 */
  createExtensionUiContext(): ExtensionUIContext {
    // 无界面终端只需 terminal + requestRender，和 TUI 的完整接口不兼容，
    // 所以这里显式标参数类型，最后整体断言（pi-web 用 ExtensionUiContextLike 做同样的事）。
    return {
      select: (title: string, options: string[], opts?: { timeout?: number; signal?: AbortSignal }) => this.requestExtensionUi(
        { method: "select", title, options, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => ("value" in response ? response.value : undefined),
        opts?.timeout,
        opts?.signal,
      ),
      confirm: (title: string, message: string, opts?: { timeout?: number; signal?: AbortSignal }) => this.requestExtensionUi(
        { method: "confirm", title, message, ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        false,
        (response) => ("confirmed" in response ? response.confirmed : false),
        opts?.timeout,
        opts?.signal,
      ),
      input: (title: string, placeholder: string | undefined, opts?: { timeout?: number; signal?: AbortSignal }) => this.requestExtensionUi(
        { method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => ("value" in response ? response.value : undefined),
        opts?.timeout,
        opts?.signal,
      ),
      editor: (title: string, prefill: string | undefined, opts?: { timeout?: number; signal?: AbortSignal }) => this.requestExtensionUi(
        { method: "editor", title, ...(prefill !== undefined ? { prefill } : {}), ...(opts?.timeout ? { timeout: opts.timeout } : {}) },
        undefined,
        (response) => ("value" in response ? response.value : undefined),
        opts?.timeout,
        opts?.signal,
      ),
      notify: (message: string, type?: "info" | "warning" | "error") => {
        this.emit({ type: "extension_ui_request", id: randomUUID(), method: "notify", message, notifyType: type } as AgentEventLike);
      },
      onTerminalInput: () => () => {},
      setStatus: (key: string, text: string | undefined) => {
        if (text === undefined) this.extensionStatuses.delete(key);
        else this.extensionStatuses.set(key, text);
        this.emit({ type: "extension_ui_request", id: randomUUID(), method: "setStatus", statusKey: key, statusText: text } as AgentEventLike);
      },
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: (key: string, content: string[] | ((tui: unknown, theme: unknown) => unknown) | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }) => {
        if (!this.isAlive() || this.extensionWidgetsResetting) return;
        if (typeof content === "function") {
          this.setExtensionWidgetFactory(key, content as unknown as ExtensionWidgetFactory, options);
          return;
        }
        if (content !== undefined && !Array.isArray(content)) return;
        if (content === undefined) {
          this.clearExtensionWidget(key);
          return;
        }
        const generation = this.activeExtensionWidgets.has(key)
          ? this.clearExtensionWidget(key)
          : this.nextExtensionWidgetGeneration(key);
        if (this.extensionWidgetGenerations.get(key) !== generation) return;
        this.extensionWidgets.set(key, {
          key,
          lines: content,
          placement: options?.placement ?? "aboveEditor",
        });
        this.emit({
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setWidget",
          widgetKey: key,
          widgetLines: content,
          widgetPlacement: options?.placement,
        } as AgentEventLike);
      },
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (title: string) => {
        this.emit({ type: "extension_ui_request", id: randomUUID(), method: "setTitle", title } as AgentEventLike);
      },
      custom: <T = unknown>(factory: unknown, options?: unknown) => this.requestExtensionCustomUi<T>(factory, options),
      pasteToEditor: (text: string) => {
        this.emit({ type: "extension_ui_request", id: randomUUID(), method: "set_editor_text", text } as AgentEventLike);
      },
      setEditorText: (text: string) => {
        this.emit({ type: "extension_ui_request", id: randomUUID(), method: "set_editor_text", text } as AgentEventLike);
      },
      getEditorText: () => "",
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      get theme() { return PLAIN_TEXT_THEME; },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({ success: false, error: "Theme switching is not supported in Pi Web extension UI yet" }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    } as unknown as ExtensionUIContext;
  }

  /**
   * 扩展在命令上下文里能用到的动作。没有树形视图、不能开新会话（单会话服务），
   * 所以除了 waitForIdle 和 reload，其余一律返回 cancelled。
   */
  createExtensionCommandContextActions() {
    return {
      waitForIdle: () => this.waitForIdle(),
      newSession: async () => ({ cancelled: true }),
      fork: async () => ({ cancelled: true }),
      navigateTree: async () => ({ cancelled: true }),
      switchSession: async () => ({ cancelled: true }),
      reload: async () => {
        this.extensionStatuses.clear();
        this.resetExtensionWidgetsForReload();
        await this.reload();
      },
    };
  }
}