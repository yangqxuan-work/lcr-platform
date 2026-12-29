import type { CSSProperties } from "react";
import type { LegalHit } from "@lcr/shared";
import { LevelBadge } from "./LevelBadge.tsx";

interface Props {
  hits: LegalHit[];
  selectedId: string | null;
  /** false 时没有足够相近的案例，相关程度没有意义，不显示。 */
  showLevel: boolean;
  onSelect: (docId: string) => void;
}

/** 候选案例列表：案例名、相关程度、裁判结果摘要、第一句关键事实和关键句数量。 */
export function CandidateList({ hits, selectedId, showLevel, onSelect }: Props) {
  if (hits.length === 0) {
    return <p className="lg-state">没有找到可以参考的案例，可以补充案情细节后再检索。</p>;
  }
  return (
    <ol className="lg-hits">
      {hits.map((hit, index) => {
        const selected = hit.doc_id === selectedId;
        const keys = hit.key_sentences ?? [];
        const lead = keys[0]?.text ?? hit.top_sentence?.text ?? "";
        return (
          <li key={hit.doc_id} style={{ "--i": index } as CSSProperties}>
            <button type="button" className="lg-hit" data-selected={selected || undefined} aria-current={selected ? "true" : undefined} onClick={() => onSelect(hit.doc_id)}>
              <span className="lg-hit-rank">{hit.rank}</span>
              <span className="lg-hit-body">
                <span className="lg-hit-top">
                  <span className="lg-hit-title">{hit.title}</span>
                  {showLevel && <LevelBadge level={hit.level} />}
                </span>
                {hit.judgement.trim() && <span className="lg-hit-judge lg-clamp-2">{hit.judgement}</span>}
                {lead && (
                  <span className="lg-hit-evidence">
                    <span className="lg-hit-evidence-tag">{keys.length > 0 ? `关键事实 ${keys.length} 句` : "关键事实"}</span>
                    <span className="lg-hit-evidence-text">{lead}</span>
                  </span>
                )}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
