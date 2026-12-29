import { getLocalePlugin } from "./registry";
import { translateMessage } from "./format";
import type { Locale, TranslationParams } from "./types";

// 给不在 React 组件里的模块（错误提示表、格式化函数）用：按当前界面语言翻译。
// I18nProvider 每次渲染前同步当前语言，所以在渲染过程或事件回调里调用都拿到最新值。
let current: Locale = "zh-CN";

export function setCurrentLocale(locale: Locale): void {
  current = locale;
}

export function getCurrentLocale(): Locale {
  return current;
}

export function translate(key: string, params?: TranslationParams): string {
  const messages = {
    [current]: getLocalePlugin(current)?.messages ?? {},
    en: getLocalePlugin("en")?.messages ?? {},
  };
  return translateMessage(current, key, messages, params);
}
