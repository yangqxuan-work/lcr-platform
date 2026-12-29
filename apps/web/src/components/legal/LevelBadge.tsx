import type { RelevanceLevel } from "@lcr/shared";
import { LEVEL_LABEL } from "./format.ts";

/** 相关程度。靠文字区分，颜色只是辅助。 */
export function LevelBadge({ level }: { level: RelevanceLevel }) {
  return (
    <span className="lg-level" data-level={level}>
      <span className="lg-level-dot" aria-hidden="true" />
      {LEVEL_LABEL[level]}
    </span>
  );
}
