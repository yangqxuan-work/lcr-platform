import { useRef, type CSSProperties, type KeyboardEvent } from "react";
import type { AppMode } from "../../lib/app-mode.ts";

export const MODE_TAB_ID: Record<AppMode, string> = {
  retrieve: "mode-tab-retrieve",
  chat: "mode-tab-chat",
};
export const MODE_PANEL_ID: Record<AppMode, string> = {
  retrieve: "mode-panel-retrieve",
  chat: "mode-panel-chat",
};

const MODES: { value: AppMode; label: string }[] = [
  { value: "retrieve", label: "类案检索" },
  { value: "chat", label: "智能体对话" },
];

interface Props {
  mode: AppMode;
  onChange: (mode: AppMode) => void;
}

export function ModeSwitch({ mode, onChange }: Props) {
  const tabs = useRef<Partial<Record<AppMode, HTMLButtonElement | null>>>({});

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = MODES.findIndex((item) => item.value === mode);
    let next = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % MODES.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + MODES.length) % MODES.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = MODES.length - 1;
    if (next < 0) return;
    event.preventDefault();
    const target = MODES[next]!.value;
    onChange(target);
    tabs.current[target]?.focus();
  };

  return (
    <div className="lg-mode" role="tablist" aria-label="工作模式" style={{ "--lg-mode-index": MODES.findIndex((item) => item.value === mode) } as CSSProperties}>
      <span className="lg-mode-pill" aria-hidden="true" />
      {MODES.map((item) => {
        const selected = item.value === mode;
        return (
          <button
            key={item.value}
            ref={(node) => { tabs.current[item.value] = node; }}
            id={MODE_TAB_ID[item.value]}
            type="button"
            role="tab"
            className="lg-mode-tab"
            aria-selected={selected}
            aria-controls={MODE_PANEL_ID[item.value]}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(item.value)}
            onKeyDown={onKeyDown}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
