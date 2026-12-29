from __future__ import annotations

import json
import os
import re
from typing import Dict, List, Optional

from .config import Config

QID_RE = re.compile(r"^-?\d{1,8}$")
DOC_RE = re.compile(r"^\d{1,10}$")


class StoreError(Exception):
    def __init__(self, status: int, code: str, message: str = ""):
        super().__init__(message or code)
        self.status, self.code, self.message = status, code, message or code


class Store:
    """LeCaRD 本地库（scripts/build_store.py 生成）。启动时一次性载入内存。"""

    def __init__(self, cfg: Config):
        d = cfg.store_dir
        need = ["queries.json", "candidates.json", "labels.json", "docs.json", "meta.json"]
        missing = [n for n in need if not os.path.exists(os.path.join(d, n))]
        if missing:
            raise FileNotFoundError(f"{d} 缺少 {missing}，先运行 python scripts/build_store.py")
        load = lambda n: json.load(open(os.path.join(d, n), encoding="utf-8"))
        self.queries_list: List[Dict] = load("queries.json")
        self.queries: Dict[str, Dict] = {q["query_id"]: q for q in self.queries_list}
        self.pools: Dict[str, List[str]] = load("candidates.json")
        self.labels: Dict[str, Dict[str, int]] = load("labels.json")
        self.docs: Dict[str, Dict] = load("docs.json")
        self.meta: Dict = load("meta.json")
        self._full_texts = load("full_texts.json") if os.path.exists(os.path.join(d, "full_texts.json")) else {}
        self._reasoning_path = os.path.join(d, "reasoning.json")
        self._reasoning: Optional[Dict[str, str]] = None
        self.doc_ids: List[str] = list(self.docs.keys())

    # ---- 校验：只接受库里存在的编号，防路径穿越和任意输入 ----
    def query(self, qid: str) -> Dict:
        qid = str(qid)
        if not QID_RE.match(qid) or qid not in self.queries:
            raise StoreError(404, "query_not_found", f"没有这个查询：{qid[:20]}")
        return self.queries[qid]

    def doc(self, doc_id: str) -> Dict:
        doc_id = str(doc_id)
        if not DOC_RE.match(doc_id) or doc_id not in self.docs:
            raise StoreError(404, "doc_not_found", f"没有这篇文书：{doc_id[:20]}")
        return self.docs[doc_id]

    def full_text(self, doc_id: str) -> str:
        return self._full_texts.get(str(doc_id), "")

    def reasoning(self, doc_id: str) -> str:
        if self._reasoning is None:
            self._reasoning = (
                json.load(open(self._reasoning_path, encoding="utf-8")) if os.path.exists(self._reasoning_path) else {}
            )
        return self._reasoning.get(str(doc_id), "")

    def list_queries(self, split: str = "all", limit: int = 10) -> List[Dict]:
        """split=all 是 eval+test，不含 train；train 只有明确要求时才返回。"""
        if split not in ("eval", "test", "train", "all"):
            raise StoreError(400, "bad_split", "split 只能是 eval / test / train / all")
        wanted = [q for q in self.queries_list if (q["split"] != "train" if split == "all" else q["split"] == split)]
        return wanted[: max(1, min(int(limit), 200))]

    def pool(self, qid: str) -> List[str]:
        return list(self.pools.get(self.query(qid)["query_id"], []))

    def candidates(self, qid: str) -> List[str]:
        """某个案情的候选案例：有人工标注的文书（labels.json 的顺序）；没有标注时取候选池前 30 篇。"""
        qid = self.query(qid)["query_id"]
        labelled = [d for d in self.labels.get(qid, {}) if d in self.docs]
        return labelled or self.pools.get(qid, [])[:30]

    def label(self, qid: str, doc_id: str) -> Optional[int]:
        return self.labels.get(str(qid), {}).get(str(doc_id))
