import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { LegalHit, LegalSessionCases } from "@lcr/shared";
import { legalApi } from "../../lib/legal-api.ts";
import { CaseDetail } from "./CaseDetail.tsx";
import { Modal } from "./Modal.tsx";
import "../../styles/legal.css";

// 对话里的案例名可以点开：会话关联的候选案例由服务端给出（只有名次、名称、相关程度），
// 回答里的 [《案例名》](#case-<编号>) 链接和裸写的《案例名》都变成按钮，点开是和检索工作台一样的案例详情。

type SessionCase = LegalSessionCases["cases"][number];

interface CaseLinks {
  byId: ReadonlyMap<string, SessionCase>;
  /** 案例名 → 编号，用来把回答里裸写的《案例名》补成链接。 */
  byTitle: ReadonlyMap<string, string>;
  open: (docId: string) => void;
}

const CaseLinksContext = createContext<CaseLinks | null>(null);

export const CASE_HREF_PREFIX = "#case-";

export function useCaseLinks(): CaseLinks | null {
  return useContext(CaseLinksContext);
}

/** 把回答里还没有链接的《案例名》换成 [《案例名》](#case-编号)；已在链接里的、代码里的不动。 */
export function linkCaseTitles(markdown: string, byTitle: ReadonlyMap<string, string>): string {
  if (byTitle.size === 0 || !markdown.includes("《")) return markdown;
  const parts = markdown.split(/(```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\))/);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return part;
      return part.replace(/《([^《》\n]{2,80})》/g, (whole, title: string) => {
        const docId = byTitle.get(title.trim());
        return docId ? `[${whole}](${CASE_HREF_PREFIX}${docId})` : whole;
      });
    })
    .join("");
}

export function CaseLinksProvider({ sessionId, refreshKey, children }: { sessionId: string | null; refreshKey: unknown; children: ReactNode }) {
  const [data, setData] = useState<LegalSessionCases>({ history_id: null, cases: [] });
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    if (!sessionId) {
      setData({ history_id: null, cases: [] });
      return;
    }
    let cancelled = false;
    legalApi.sessionCases(sessionId).then(
      (next) => { if (!cancelled) setData(next); },
      () => { /* 拿不到就不做链接，回答照常显示 */ },
    );
    return () => { cancelled = true; };
  }, [sessionId, refreshKey]);

  const open = useCallback((docId: string) => setOpenId(docId), []);
  const value = useMemo<CaseLinks>(() => {
    const byId = new Map(data.cases.map((item) => [item.doc_id, item]));
    const byTitle = new Map<string, string>();
    for (const item of data.cases) if (!byTitle.has(item.title)) byTitle.set(item.title, item.doc_id);
    return { byId, byTitle, open };
  }, [data, open]);

  const current = openId ? value.byId.get(openId) : undefined;
  const hit: LegalHit | null = current
    ? { doc_id: current.doc_id, rank: current.rank, level: current.level, title: current.title, judgement: "", top_sentence: null }
    : null;

  return (
    <CaseLinksContext.Provider value={value}>
      {children}
      {hit && data.history_id && (
        <Modal title={hit.title} onClose={() => setOpenId(null)}>
          <div className="lg-root lg-case-modal">
            <CaseDetail historyId={data.history_id} hit={hit} showLevel />
          </div>
        </Modal>
      )}
    </CaseLinksContext.Provider>
  );
}

/** 回答里的案例链接：会话里有这个案例就是按钮，没有就是普通文字（不跳转到无效地址）。 */
export function CaseLinkButton({ docId, children }: { docId: string; children: ReactNode }) {
  const links = useCaseLinks();
  const item = links?.byId.get(docId);
  if (!links || !item) return <span>{children}</span>;
  return (
    <button type="button" className="lg-case-link" data-level={item.level} title={`打开第 ${item.rank} 个案例`} onClick={() => links.open(docId)}>
      {children}
    </button>
  );
}
