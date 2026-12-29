// 检索过程的分步展示：纯计时逻辑，不依赖 React 和浏览器，时钟可注入，方便测试。
// 步骤靠计时器往前走；最后一步要等响应回来（并且已经过了最短时长）才完成，所以不会拖慢较慢的响应，也不会让很快的响应一闪而过。

export type StageKind = "open";

export interface StageSpec {
  labels: readonly string[];
  /** 前面每一步的时长。 */
  stepMs: number;
  /** 从开始到展示结果的最短时长。 */
  minTotalMs: number;
  /** 响应晚于计划时，最后一步完成前的停顿。 */
  settleMs: number;
  /** 最后一步打勾之后，到揭晓结果之间的停顿。 */
  revealMs: number;
}

/** 检索结果揭晓前的三步。 */
export const PRECOMPUTED_LABELS = ["分析案情要素", "匹配相近判例", "标注关键事实"] as const;
export const OPEN_LABELS = ["读取检索记录", "整理候选案例"] as const;

const SPECS: Record<StageKind, StageSpec> = {
  open: { labels: OPEN_LABELS, stepMs: 200, minTotalMs: 600, settleMs: 100, revealMs: 120 },
};

/** 偏好减少动画时不分步：只留一个很短的加载状态。 */
export const REDUCED_MIN_MS = 250;

export function specFor(kind: StageKind, reduced: boolean): StageSpec {
  const base = SPECS[kind];
  if (!reduced) return base;
  return { ...base, labels: [], stepMs: 0, minTotalMs: REDUCED_MIN_MS, settleMs: 0, revealMs: 0 };
}

export interface StageView {
  labels: readonly string[];
  /** 下标小于 done 的步骤已完成，等于 done 的正在进行，其余等待；done === labels.length 表示全部完成。 */
  done: number;
  /** 正在展示预计算结果的读取过程，界面据此显示「预计算结果」标记和「跳过」。 */
  precomputed?: boolean;
}

export interface Scheduler {
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realScheduler: Scheduler = {
  now: () => Date.now(),
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface StageRun {
  /** 响应已经回来；重复调用无效。 */
  resolve(): void;
  /** 出错或离开页面：停掉所有计时器，不再触发 onDone。 */
  cancel(): void;
}

export type SearchOutcome = "precomputed" | "live";

export interface SearchRun {
  /** 响应回来了，并且已知结果是预计算的还是实时的；重复调用无效。 */
  resolve(outcome: SearchOutcome): void;
  /** 分步展示中点「跳过」：马上揭晓结果。 */
  skip(): void;
  /** 出错、取消或离开页面：停掉所有计时器，不再触发 onDone。 */
  cancel(): void;
}

/** 预计算结果的分步展示总长，落在 1.5 到 2.5 秒之间。 */
export const PRECOMPUTED_TOTAL_MS = 1900;
/** 请求本身已经很慢时，分步展示的最短长度，不再叠加一整段等待。 */
export const PRECOMPUTED_MIN_AFTER_MS = 600;
/** 实时检索返回后，到揭晓结果之间的最短时间，避免一闪而过。 */
export const LIVE_MIN_MS = 250;

/**
 * 一次检索的过程展示。请求在途时只有「正在检索」一行（labels 为空）；
 * 响应回来后才知道是不是预计算：预计算的播「检查案情 → 读取预计算结果 → 整理候选案例」，
 * 实时检索的直接揭晓。真实响应回来之前不会完成任何一步。
 */
export function startSearchStage(
  hooks: { onChange: (view: StageView) => void; onDone: () => void },
  options: { reduced: boolean },
  scheduler: Scheduler = realScheduler,
): SearchRun {
  const startedAt = scheduler.now();
  let stopped = false;
  let resolved = false;
  let finished = false;
  let inner: StageRun | null = null;
  const handles: unknown[] = [];

  const reveal = () => {
    if (stopped || finished) return;
    finished = true;
    hooks.onDone();
  };
  const later = (fn: () => void, ms: number) => {
    handles.push(scheduler.set(() => { if (!stopped) fn(); }, Math.max(0, ms)));
  };

  hooks.onChange({ labels: [], done: 0 });

  return {
    resolve(outcome) {
      if (resolved || stopped) return;
      resolved = true;
      const elapsed = scheduler.now() - startedAt;
      if (outcome === "live" || options.reduced) {
        if (outcome === "precomputed") hooks.onChange({ labels: [], done: 0, precomputed: true });
        later(reveal, (options.reduced ? REDUCED_MIN_MS : LIVE_MIN_MS) - elapsed);
        return;
      }
      const remaining = Math.min(PRECOMPUTED_TOTAL_MS, Math.max(PRECOMPUTED_MIN_AFTER_MS, PRECOMPUTED_TOTAL_MS - elapsed));
      const spec: StageSpec = {
        labels: PRECOMPUTED_LABELS,
        stepMs: Math.round(remaining / PRECOMPUTED_LABELS.length),
        minTotalMs: remaining,
        settleMs: 80,
        revealMs: 120,
      };
      inner = startStage(spec, { onChange: (view) => hooks.onChange({ ...view, precomputed: true }), onDone: reveal }, scheduler);
      inner.resolve();
    },
    skip() {
      if (stopped || finished || !resolved) return;
      inner?.cancel();
      reveal();
    },
    cancel() {
      stopped = true;
      inner?.cancel();
      handles.forEach((handle) => scheduler.clear(handle));
    },
  };
}

export function startStage(
  spec: StageSpec,
  hooks: { onChange: (view: StageView) => void; onDone: () => void },
  scheduler: Scheduler = realScheduler,
): StageRun {
  const startedAt = scheduler.now();
  const total = spec.labels.length;
  let done = 0;
  let resolvedAt: number | null = null;
  let finished = false;
  let lastScheduled = false;
  let stopped = false;
  const handles: unknown[] = [];

  const emit = () => hooks.onChange({ labels: spec.labels, done });
  const later = (fn: () => void, ms: number) => {
    handles.push(scheduler.set(() => { if (!stopped) fn(); }, Math.max(0, ms)));
  };

  const reveal = () => {
    if (stopped || finished) return;
    finished = true;
    hooks.onDone();
  };

  // 最后一步完成的时刻：不早于「最短时长减去揭晓停顿」，响应晚了则等响应后再停一小会儿。
  const finishLast = () => {
    if (stopped || finished || lastScheduled || resolvedAt === null || done >= total) return;
    lastScheduled = true;
    const earliest = startedAt + spec.minTotalMs - spec.revealMs;
    const at = Math.max(earliest, resolvedAt + spec.settleMs);
    later(() => {
      done = total;
      emit();
      later(reveal, spec.revealMs);
    }, at - scheduler.now());
  };

  if (total === 0) {
    // 减少动画：没有步骤，等响应并满足最短时长即可。
    emit();
    return {
      resolve() {
        if (resolvedAt !== null || stopped) return;
        resolvedAt = scheduler.now();
        later(reveal, startedAt + spec.minTotalMs - resolvedAt);
      },
      cancel() {
        stopped = true;
        handles.forEach((handle) => scheduler.clear(handle));
      },
    };
  }

  emit();
  // 前 total-1 步按固定节奏完成；最后一步等响应。
  for (let step = 1; step < total; step += 1) {
    later(() => {
      done = step;
      emit();
      if (step === total - 1) finishLast();
    }, step * spec.stepMs);
  }
  if (total === 1) finishLast();

  return {
    resolve() {
      if (resolvedAt !== null || stopped) return;
      resolvedAt = scheduler.now();
      if (done >= total - 1) finishLast();
    },
    cancel() {
      stopped = true;
      handles.forEach((handle) => scheduler.clear(handle));
    },
  };
}
