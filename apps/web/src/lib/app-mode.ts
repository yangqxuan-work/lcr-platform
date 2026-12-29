export type AppMode = "retrieve" | "chat";

export const DEFAULT_APP_MODE: AppMode = "retrieve";

const STORAGE_KEY = "lcr:app-mode";

export interface ModeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): ModeStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadAppMode(storage: ModeStorage | null = browserStorage()): AppMode {
  if (!storage) return DEFAULT_APP_MODE;
  try {
    const value = storage.getItem(STORAGE_KEY);
    return value === "chat" || value === "retrieve" ? value : DEFAULT_APP_MODE;
  } catch {
    return DEFAULT_APP_MODE;
  }
}

export function saveAppMode(mode: AppMode, storage: ModeStorage | null = browserStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, mode);
  } catch {
    // 隐私模式或存储被禁用时，只是不记住选择
  }
}
