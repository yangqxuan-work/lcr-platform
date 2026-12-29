import type { RelevanceLevel } from "@lcr/shared";
import { QUERY_TEXT_MAX, QUERY_TEXT_MIN } from "../../lib/legal-prompts.ts";

// 类案检索界面的纯换算：相对时间、等级文字、关键句分组。不依赖 React，node 下可直接测试。

export const LEVEL_LABEL: Record<RelevanceLevel, string> = {
  high: "高度相关",
  medium: "相关",
  low: "可参考",
};

/** 关键句的事实类别，按刑事案件比对时的阅读顺序排列；不在表里的类别排在最后。 */
export const ASPECT_ORDER = ["犯罪行为", "手段方式", "犯罪对象", "数额数量", "危害后果", "主观方面", "主体身份", "量刑情节", "到案与赔偿"] as const;

export function aspectRank(aspect: string | null): number {
  const index = aspect ? (ASPECT_ORDER as readonly string[]).indexOf(aspect) : -1;
  return index < 0 ? ASPECT_ORDER.length : index;
}

/** 把关键句按事实类别分组，组内保持原文顺序。没有类别的归到「其他事实」。 */
export function groupByAspect<T extends { aspect: string | null }>(items: readonly T[]): { aspect: string; items: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const item of [...items].sort((a, b) => aspectRank(a.aspect) - aspectRank(b.aspect))) {
    const key = item.aspect ?? "其他事实";
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups].map(([aspect, list]) => ({ aspect, items: list }));
}

/** 数据源字段为空时的占位。 */
export const MISSING_TEXT = "文书未载明此部分";

export function isBlank(text: string | null | undefined): boolean {
  return !text || text.trim().length === 0;
}

/** 「3 分钟前」这类相对时间；ms 是毫秒时间戳，超过一周显示日期。 */
export function relativeTime(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms)) return "";
  const diff = now - ms;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return `${sameYear ? "" : `${date.getFullYear()}年`}${date.getMonth() + 1}月${date.getDate()}日`;
}

/** 案情输入的校验：合格返回 null，否则给一句中文提示；超过上限只提示，不截断。 */
export function queryProblem(text: string): string | null {
  const length = text.trim().length;
  if (length < QUERY_TEXT_MIN) return `请至少输入 ${QUERY_TEXT_MIN} 个字的案情`;
  if (length > QUERY_TEXT_MAX) return `案情最多 ${QUERY_TEXT_MAX} 个字，现在有 ${length} 个字，请精简后再检索（输入的内容已保留）`;
  return null;
}
