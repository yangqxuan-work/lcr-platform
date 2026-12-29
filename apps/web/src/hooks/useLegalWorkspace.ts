import { useCallback, useEffect, useRef, useState } from "react";
import type { LegalHistoryItem, LegalRetrieval } from "@lcr/shared";
import { legalApi, legalErrorMessage } from "../lib/legal-api.ts";
import { specFor, startStage, type StageRun, type StageView } from "../lib/stage-timeline.ts";
import { prefersReducedMotion } from "./useStage.ts";

export interface LegalWorkspace {
  items: LegalHistoryItem[];
  /** 第一次拿到历史列表之前为 loading。 */
  listStatus: "loading" | "ready";
  listError: string | null;
  /** 正在看的检索（刚完成的，或从历史打开的）；null 表示回到首页。 */
  current: LegalRetrieval | null;
  /** 侧栏里要高亮的那条历史，打开过程中也会先高亮。 */
  activeId: string | null;
  opening: boolean;
  /** 打开历史时的分步进度；不在打开时为 null。 */
  openStage: StageView | null;
  openError: string | null;
  refresh: () => Promise<void>;
  open: (id: string) => Promise<void>;
  retryOpen: () => void;
  /** 返回错误说明；成功时返回 null。 */
  remove: (id: string) => Promise<string | null>;
  startNew: () => void;
  accept: (retrieval: LegalRetrieval) => void;
}

export function useLegalWorkspace(): LegalWorkspace {
  const [items, setItems] = useState<LegalHistoryItem[]>([]);
  const [listStatus, setListStatus] = useState<"loading" | "ready">("loading");
  const [listError, setListError] = useState<string | null>(null);
  const [current, setCurrent] = useState<LegalRetrieval | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [openStage, setOpenStage] = useState<StageView | null>(null);
  const openRun = useRef<StageRun | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const listTicket = useRef(0);
  const openTicket = useRef(0);
  const lastOpenId = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    const ticket = ++listTicket.current;
    try {
      const res = await legalApi.history();
      if (ticket !== listTicket.current) return;
      setItems(res.items);
      setListError(null);
    } catch (error) {
      if (ticket !== listTicket.current) return;
      setListError(legalErrorMessage(error));
    } finally {
      if (ticket === listTicket.current) setListStatus("ready");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const stopOpenRun = useCallback(() => {
    openRun.current?.cancel();
    openRun.current = null;
    setOpenStage(null);
  }, []);

  useEffect(() => () => openRun.current?.cancel(), []);

  const open = useCallback(async (id: string) => {
    const ticket = ++openTicket.current;
    lastOpenId.current = id;
    openRun.current?.cancel();
    setActiveId(id);
    setCurrent(null);
    setOpening(true);
    setOpenError(null);
    let loaded: LegalRetrieval | null = null;
    const run = startStage(specFor("open", prefersReducedMotion()), {
      onChange: (view) => { if (ticket === openTicket.current) setOpenStage(view); },
      onDone: () => {
        if (ticket !== openTicket.current || !loaded) return;
        openRun.current = null;
        setOpenStage(null);
        setCurrent(loaded);
        setOpening(false);
      },
    });
    openRun.current = run;
    try {
      loaded = await legalApi.historyItem(id);
      run.resolve();
    } catch (error) {
      run.cancel();
      if (ticket !== openTicket.current) return;
      openRun.current = null;
      setOpenStage(null);
      setOpenError(legalErrorMessage(error));
      setOpening(false);
    }
  }, []);

  const retryOpen = useCallback(() => {
    if (lastOpenId.current) void open(lastOpenId.current);
  }, [open]);

  const startNew = useCallback(() => {
    openTicket.current += 1;
    stopOpenRun();
    lastOpenId.current = null;
    setCurrent(null);
    setActiveId(null);
    setOpening(false);
    setOpenError(null);
  }, [stopOpenRun]);

  const accept = useCallback((retrieval: LegalRetrieval) => {
    openTicket.current += 1;
    stopOpenRun();
    lastOpenId.current = retrieval.id;
    setCurrent(retrieval);
    setActiveId(retrieval.id);
    setOpening(false);
    setOpenError(null);
    void refresh();
  }, [refresh, stopOpenRun]);

  const remove = useCallback(async (id: string): Promise<string | null> => {
    try {
      await legalApi.deleteHistory(id);
    } catch (error) {
      return legalErrorMessage(error);
    }
    setItems((list) => list.filter((item) => item.id !== id));
    if (lastOpenId.current === id) startNew();
    void refresh();
    return null;
  }, [refresh, startNew]);

  return {
    items,
    listStatus,
    listError,
    current,
    activeId,
    opening,
    openStage,
    openError,
    refresh,
    open,
    retryOpen,
    remove,
    startNew,
    accept,
  };
}
