import { flushSync } from "react-dom";

// 视图切换动画：浏览器支持 View Transitions 时，让状态变化带过渡；不支持、或用户要求减少动效时，直接更新。
// runTransition 不碰全局对象，node 下可以直接测试。

export type TransitionDirection = "forward" | "back";

export const TRANSITION_ATTRIBUTE = "data-vt-dir";

export interface ViewTransitionHandle {
  finished: Promise<unknown>;
  ready?: Promise<unknown>;
  updateCallbackDone?: Promise<unknown>;
}

export interface TransitionRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

export interface TransitionEnv {
  root: TransitionRoot;
  /** 没有这个函数就是浏览器不支持。 */
  start?: (update: () => void) => ViewTransitionHandle;
  reducedMotion: boolean;
  /** 让 React 在回调返回前把状态落到 DOM 上，浏览器才能拍到「之后」的画面。 */
  flush: (update: () => void) => void;
}

export function runTransition(update: () => void, direction: TransitionDirection, env: TransitionEnv): void {
  if (!env.start || env.reducedMotion) {
    update();
    return;
  }
  env.root.setAttribute(TRANSITION_ATTRIBUTE, direction);
  const clear = () => env.root.removeAttribute(TRANSITION_ATTRIBUTE);
  let transition: ViewTransitionHandle;
  try {
    transition = env.start(() => env.flush(update));
  } catch {
    clear();
    update();
    return;
  }
  // 浏览器放弃过渡时（页面在后台、元素不可截图等）状态已经更新，只是没有动画；别让它变成未处理的拒绝。
  const ignore = () => {};
  transition.ready?.catch(ignore);
  transition.updateCallbackDone?.catch(ignore);
  transition.finished.then(clear, clear);
}

function browserEnv(): TransitionEnv | null {
  if (typeof document === "undefined" || typeof window === "undefined") return null;
  const doc = document as Document & { startViewTransition?: (callback: () => void) => ViewTransitionHandle };
  const reducedMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  return {
    root: document.documentElement,
    start: typeof doc.startViewTransition === "function" ? (update) => doc.startViewTransition!(update) : undefined,
    reducedMotion,
    flush: (update) => flushSync(update),
  };
}

/** forward：从检索去对话；back：从对话回检索。 */
export function withViewTransition(update: () => void, direction: TransitionDirection = "forward"): void {
  const env = browserEnv();
  if (!env) {
    update();
    return;
  }
  runTransition(update, direction, env);
}
