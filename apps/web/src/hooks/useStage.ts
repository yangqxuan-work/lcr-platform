import { useCallback, useEffect, useRef, useState } from "react";
import { startSearchStage, type SearchRun, type StageView } from "../lib/stage-timeline.ts";

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 一次检索的过程展示；组件卸载时自动取消。onDone 在响应回来并且展示完之后才触发，只有最后一次 begin 有效。 */
export function useSearchStage(): {
  view: StageView | null;
  begin: (onDone: () => void) => SearchRun;
  skip: () => void;
  cancel: () => void;
} {
  const [view, setView] = useState<StageView | null>(null);
  const current = useRef<SearchRun | null>(null);

  const cancel = useCallback(() => {
    current.current?.cancel();
    current.current = null;
    setView(null);
  }, []);

  const begin = useCallback((onDone: () => void) => {
    current.current?.cancel();
    current.current = null;
    let run: SearchRun | null = null;
    run = startSearchStage(
      {
        onChange: (next) => { if (current.current === run || current.current === null) setView(next); },
        onDone: () => {
          if (current.current !== run) return;
          current.current = null;
          setView(null);
          onDone();
        },
      },
      { reduced: prefersReducedMotion() },
    );
    current.current = run;
    return run;
  }, []);

  const skip = useCallback(() => current.current?.skip(), []);

  useEffect(() => () => current.current?.cancel(), []);
  return { view, begin, skip, cancel };
}

/** 刚出现的一小段时间内为 true：入场动画只在第一次出现时播，之后切换显示隐藏不会重播。 */
export function useFresh(ms: number): boolean {
  const [fresh, setFresh] = useState(true);
  useEffect(() => {
    const timer = window.setTimeout(() => setFresh(false), ms);
    return () => window.clearTimeout(timer);
  }, [ms]);
  return fresh;
}
