"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useI18n } from "@/hooks/useI18n";

// 快速开始引导。账号第一次进来自动弹出，看完或跳过后只能从 设置 → 常规 → 引导 再打开。
// 每一步圈出真实界面上的入口（data-tour 锚点），示例区里的内容都是示例。
// 锚点不在屏幕上（手机收起侧栏、停在某个会话里）时退回居中弹窗。

const STEPS = [
  { key: "pick", target: "starters" },
  { key: "evidence", target: "composer" },
  { key: "compare", target: "composer" },
] as const;
type Step = (typeof STEPS)[number]["key"];

const RING_PAD = 6;
const GAP = 12;
const MARGIN = 16;

type Box = { top: number; left: number; width: number; height: number; radius: number };

type Translate = (key: string, params?: Record<string, string | number>) => string;

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 找到锚点并量出位置；不存在、没尺寸或在屏幕外都算找不到。scroll 为真时先把它滚进可见区。 */
function measureTarget(name: string, scroll: boolean): Box | null {
  const element = document.querySelector<HTMLElement>(`[data-tour="${name}"]`);
  if (!element) return null;
  let rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0 || rect.right <= 0 || rect.left >= window.innerWidth) return null;
  if (scroll && (rect.top < 0 || rect.bottom > window.innerHeight)) {
    element.scrollIntoView({ block: "nearest" });
    rect = element.getBoundingClientRect();
  }
  if (rect.bottom <= 0 || rect.top >= window.innerHeight) return null;
  const radius = Number.parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0;
  return { top: rect.top, left: rect.left, width: rect.width, height: rect.height, radius };
}

function sameBox(a: Box | null, b: Box | null): boolean {
  if (!a || !b) return a === b;
  return a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height && a.radius === b.radius;
}

/** 弹窗放锚点下方或上方，侧栏里的锚点先试右侧；都放不下就放空间大的一侧并限高，示例区跟着收。 */
function place(target: Box, width: number, height: number): CSSProperties {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const above = target.top - RING_PAD - GAP;
  const below = target.top + target.height + RING_PAD + GAP;
  const right = target.left + target.width + RING_PAD + GAP;
  const clampLeft = (x: number) => Math.max(MARGIN, Math.min(x, vw - MARGIN - width));
  const clampTop = (y: number) => Math.max(MARGIN, Math.min(y, vh - MARGIN - height));
  const centered = clampLeft(target.left + target.width / 2 - width / 2);
  if (target.left + target.width < vw * 0.35 && right + width <= vw - MARGIN) {
    return { top: clampTop(target.top + target.height - height), left: right, maxHeight: vh - MARGIN * 2 };
  }
  if (below + height <= vh - MARGIN) return { top: below, left: centered };
  if (above - height >= MARGIN) return { top: above - height, left: centered };
  const spaceBelow = vh - MARGIN - below;
  const spaceAbove = above - MARGIN;
  return spaceBelow >= spaceAbove
    ? { top: below, left: centered, maxHeight: spaceBelow }
    : { top: MARGIN, left: centered, maxHeight: spaceAbove };
}

/** 0→1 的动画进度，delay 毫秒后开始；系统要求减少动态时直接给 1。 */
function useProgress(duration: number, delay = 0): number {
  const [progress, setProgress] = useState(() => (reducedMotion() ? 1 : 0));
  useEffect(() => {
    if (reducedMotion()) return;
    let frame = 0;
    const start = performance.now() + delay;
    const tick = (now: number) => {
      const next = Math.min(1, Math.max(0, (now - start) / duration));
      setProgress(next);
      if (next < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [duration, delay]);
  return progress;
}

export function OnboardingTour({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [index, setIndex] = useState(0);
  const [box, setBox] = useState<Box | null>(null);
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const { key: step, target } = STEPS[index];
  const last = index === STEPS.length - 1;

  // 量锚点：换步骤时滚到可见处。新对话页可能晚几帧才渲染，前 20 帧找不到就继续找；之后定时重量，跟上布局变化。
  useLayoutEffect(() => {
    let frame = 0;
    let tries = 0;
    const update = () => {
      const next = measureTarget(target, false);
      setBox((prev) => (sameBox(prev, next) ? prev : next));
    };
    const first = () => {
      const found = measureTarget(target, true);
      setBox(found);
      if (!found && tries++ < 20) frame = requestAnimationFrame(first);
    };
    first();
    const timer = window.setInterval(update, 250);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(frame);
      window.clearInterval(timer);
      window.removeEventListener("resize", update);
    };
  }, [target]);

  // 按弹窗的完整高度（示例区没被压缩时）找位置。
  useLayoutEffect(() => {
    const surface = dialogRef.current;
    if (!box || !surface) {
      setPos(null);
      return;
    }
    const demo = surface.querySelector<HTMLElement>(".onboarding-demo");
    const natural = surface.offsetHeight + (demo ? demo.scrollHeight - demo.clientHeight : 0);
    setPos(place(box, surface.offsetWidth, natural));
  }, [box, index]);

  // 弹窗被限高、示例区放不下时，底部淡出，不留一刀切的半行。
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const demo = dialogRef.current?.querySelector<HTMLElement>(".onboarding-demo");
    setClipped(Boolean(demo && demo.scrollHeight - demo.clientHeight > 1));
  }, [pos, box, index]);

  // 打开时把焦点放到“下一步”，关掉后还给原来的元素。
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    primaryRef.current?.focus();
    return () => previous?.focus();
  }, []);

  // “上一步”在第一步会消失，焦点跟着丢的话拉回主按钮。
  useEffect(() => {
    if (!dialogRef.current?.contains(document.activeElement)) primaryRef.current?.focus();
  }, [index]);

  // Esc 等于跳过。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowRight" && !last) setIndex(index + 1);
    else if (event.key === "ArrowLeft" && index > 0) setIndex(index - 1);
    if (event.key !== "Tab") return;
    // Tab 只在弹窗的按钮间转，示例区里的按钮不参与。
    const items = dialogRef.current?.querySelectorAll<HTMLElement>(".onboarding-head button:not(:disabled), .onboarding-foot button:not(:disabled)");
    if (!items || items.length === 0) return;
    const first = items[0];
    const end = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      end.focus();
    } else if (!event.shiftKey && document.activeElement === end) {
      event.preventDefault();
      first.focus();
    }
  };

  const ringStyle: CSSProperties | undefined = box
    ? {
        top: box.top - RING_PAD,
        left: box.left - RING_PAD,
        width: box.width + RING_PAD * 2,
        height: box.height + RING_PAD * 2,
        borderRadius: box.radius + RING_PAD,
      }
    : undefined;

  return (
    <div className="onboarding-backdrop" data-spotlight={box ? "true" : undefined}>
      {ringStyle && <div className="onboarding-ring" style={ringStyle} aria-hidden="true" />}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-heading"
        className="onboarding-surface"
        data-placed={box ? "true" : undefined}
        style={box ? { ...pos, visibility: pos ? undefined : "hidden" } : undefined}
        onKeyDown={handleKeyDown}
      >
        <div className="onboarding-head">
          <span id="onboarding-heading" className="onboarding-kicker">
            {t("onboarding.title")} · {t("onboarding.progress", { current: index + 1, total: STEPS.length })}
            <span className="onboarding-sample-tag">{t("onboarding.sampleTag")}</span>
          </span>
          <button type="button" className="btn-ghost" onClick={onClose}>{t("onboarding.skip")}</button>
        </div>
        <div className="onboarding-demo" key={step} data-clipped={clipped || undefined} aria-hidden="true" inert>
          <Demo step={step} />
        </div>
        <div aria-live="polite">
          <h2 className="onboarding-title">{t(`onboarding.${step}.title`)}</h2>
          <p className="onboarding-body">{t(`onboarding.${step}.body`)}</p>
        </div>
        <div className="onboarding-foot">
          <div className="onboarding-dots" aria-hidden="true">
            {STEPS.map((item, i) => <span key={item.key} data-active={i === index || undefined} />)}
          </div>
          <div className="onboarding-actions">
            {index > 0 && <button type="button" className="btn-secondary" onClick={() => setIndex(index - 1)}>{t("onboarding.back")}</button>}
            <button ref={primaryRef} type="button" className="btn-primary" onClick={() => (last ? onClose() : setIndex(index + 1))}>
              {last ? t("onboarding.done") : t("onboarding.next")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 示例区：全是示例文字，不连后端。 */
function Demo({ step }: { step: Step }) {
  const { t } = useI18n();
  if (step === "pick") return <PickDemo />;
  if (step === "evidence") {
    return (
      <div className="onboarding-demo-pad">
        <p className="onboarding-sample-answer">
          {t("tour2.evidence.before")}
          <mark>{t("tour2.evidence.mark")}</mark>
          {t("tour2.evidence.after")}
        </p>
      </div>
    );
  }
  return (
    <div className="onboarding-demo-pad">
      <p className="onboarding-sample-answer">{t("tour2.compare.sample")}</p>
      <p className="onboarding-sample-answer">「{t("tour2.compare.quote")}」</p>
    </div>
  );
}

function PickDemo() {
  const { t } = useI18n();
  const value = t("tour2.pick.value");
  const typed = Math.round(useProgress(value.length * 45, 250) * value.length);
  return (
    <div className="onboarding-demo-pad">
      <div className="onboarding-field">
        <span className="onboarding-field-label">{t("tour2.pick.label")}</span>
        <input className="onboarding-field-input" value={value.slice(0, typed)} readOnly tabIndex={-1} />
      </div>
    </div>
  );
}
