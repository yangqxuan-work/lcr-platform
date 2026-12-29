"use client";

import { useMemo } from "react";
import { AnsiUp } from "ansi_up";

/**
 * 渲染带 ANSI SGR 转义序列的文本（扩展 widget / 状态栏 / 自定义界面输出）。
 * 用 ansi_up 完整支持 16/256/24 位色、粗体/斜体/下划线/删除线、链接等；
 * 它默认转义 HTML 实体，所以组件文本无法注入标记。
 */

export function AnsiText({ text }: { text: string }) {
  const html = useMemo(() => new AnsiUp().ansi_to_html(text), [text]);
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
}