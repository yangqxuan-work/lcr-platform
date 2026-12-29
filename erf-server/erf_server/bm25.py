from __future__ import annotations

import json
import os
import re
import time
from typing import Dict, List, Optional, Sequence

import numpy as np

_RUN = re.compile(r"[一-鿿A-Za-z0-9]+")
SHIFT = 21  # 码点 < 2^21


def bigram_keys(text: str) -> np.ndarray:
    """字符 bigram：只在连续的汉字/字母/数字里取相邻两字，不跨标点。返回 int64 键（a<<21|b）。"""
    runs = _RUN.findall(text or "")
    if not runs:
        return np.zeros(0, dtype=np.int64)
    arr = np.frombuffer("\0".join(runs).encode("utf-32-le"), dtype=np.uint32).astype(np.int64)
    if len(arr) < 2:
        return np.zeros(0, dtype=np.int64)
    a, b = arr[:-1], arr[1:]
    ok = (a != 0) & (b != 0)
    return ((a << SHIFT) | b)[ok]


def bigram_text(key: int) -> str:
    return chr(key >> SHIFT) + chr(key & ((1 << SHIFT) - 1))


class Bm25Index:
    K1 = 1.2
    B = 0.75

    def __init__(self, d: Dict):
        self.term_keys: np.ndarray = d["term_keys"]
        self.term_ptr: np.ndarray = d["term_ptr"]
        self.post_doc: np.ndarray = d["post_doc"]
        self.post_tf: np.ndarray = d["post_tf"]
        self.doc_len: np.ndarray = d["doc_len"]
        self.doc_ids: List[str] = d["doc_ids"]
        self.n_docs = len(self.doc_ids)
        self.avgdl = float(self.doc_len.mean()) if self.n_docs else 1.0
        self.doc_pos = {doc_id: i for i, doc_id in enumerate(self.doc_ids)}
        self.build_seconds: float = d.get("build_seconds", 0.0)

    # ---- 构建与缓存 ----
    @staticmethod
    def fingerprint(doc_ids: Sequence[str], doc_chars: Sequence[int]) -> str:
        return f"v1:{len(doc_ids)}:{sum(doc_chars)}:{doc_ids[0] if doc_ids else ''}:{doc_ids[-1] if doc_ids else ''}"

    @classmethod
    def build(cls, doc_ids: List[str], texts: List[str]) -> "Bm25Index":
        t0 = time.time()
        keys_parts, doc_parts, tf_parts = [], [], []
        doc_len = np.zeros(len(doc_ids), dtype=np.int32)
        for i, text in enumerate(texts):
            k = bigram_keys(text)
            doc_len[i] = len(k)
            if len(k) == 0:
                continue
            uk, cnt = np.unique(k, return_counts=True)
            keys_parts.append(uk)
            doc_parts.append(np.full(len(uk), i, dtype=np.int32))
            tf_parts.append(np.minimum(cnt, 65535).astype(np.uint16))
        keys = np.concatenate(keys_parts)
        docs = np.concatenate(doc_parts)
        tfs = np.concatenate(tf_parts)
        order = np.argsort(keys, kind="stable")
        keys, docs, tfs = keys[order], docs[order], tfs[order]
        del order
        term_keys, first = np.unique(keys, return_index=True)
        term_ptr = np.append(first, len(keys)).astype(np.int64)
        return cls({
            "term_keys": term_keys, "term_ptr": term_ptr, "post_doc": docs, "post_tf": tfs,
            "doc_len": doc_len, "doc_ids": list(doc_ids), "build_seconds": time.time() - t0,
        })

    def save(self, cache_dir: str, fingerprint: str) -> None:
        os.makedirs(cache_dir, exist_ok=True)
        for name in ("term_keys", "term_ptr", "post_doc", "post_tf", "doc_len"):
            np.save(os.path.join(cache_dir, name + ".npy"), getattr(self, name))
        with open(os.path.join(cache_dir, "meta.json"), "w", encoding="utf-8") as f:
            json.dump({"fingerprint": fingerprint, "doc_ids": self.doc_ids, "build_seconds": self.build_seconds}, f)

    @classmethod
    def load(cls, cache_dir: str, fingerprint: str) -> Optional["Bm25Index"]:
        meta_path = os.path.join(cache_dir, "meta.json")
        if not os.path.exists(meta_path):
            return None
        with open(meta_path, encoding="utf-8") as f:
            meta = json.load(f)
        if meta.get("fingerprint") != fingerprint:
            return None
        d: Dict = {"doc_ids": meta["doc_ids"], "build_seconds": meta.get("build_seconds", 0.0)}
        for name in ("term_keys", "term_ptr", "post_doc", "post_tf", "doc_len"):
            d[name] = np.load(os.path.join(cache_dir, name + ".npy"), mmap_mode="r")
        return cls(d)

    @classmethod
    def load_or_build(cls, cache_dir: str, doc_ids: List[str], texts_fn, doc_chars: Sequence[int]) -> "Bm25Index":
        fp = cls.fingerprint(doc_ids, doc_chars)
        idx = cls.load(cache_dir, fp)
        if idx is not None:
            return idx
        idx = cls.build(doc_ids, texts_fn())
        idx.save(cache_dir, fp)
        return idx

    # ---- 查询 ----
    def _locate(self, qkeys: np.ndarray) -> np.ndarray:
        pos = np.searchsorted(self.term_keys, qkeys)
        pos = np.minimum(pos, len(self.term_keys) - 1)
        hit = self.term_keys[pos] == qkeys
        return np.where(hit, pos, -1)

    def df(self, qkeys: np.ndarray) -> np.ndarray:
        pos = self._locate(qkeys)
        out = np.zeros(len(qkeys), dtype=np.int64)
        ok = pos >= 0
        out[ok] = self.term_ptr[pos[ok] + 1] - self.term_ptr[pos[ok]]
        return out

    def idf(self, qkeys: np.ndarray) -> np.ndarray:
        df = self.df(qkeys).astype(np.float64)
        return np.log(1.0 + (self.n_docs - df + 0.5) / (df + 0.5))

    def scores(self, query: str) -> np.ndarray:
        """查询对全库每篇文书的 BM25 分（未出现的为 0）。"""
        out = np.zeros(self.n_docs, dtype=np.float64)
        qk = np.unique(bigram_keys(query))
        if len(qk) == 0:
            return out
        pos = self._locate(qk)
        for p in pos[pos >= 0]:
            lo, hi = int(self.term_ptr[p]), int(self.term_ptr[p + 1])
            docs = np.asarray(self.post_doc[lo:hi])
            tf = np.asarray(self.post_tf[lo:hi], dtype=np.float64)
            df = hi - lo
            idf = np.log(1.0 + (self.n_docs - df + 0.5) / (df + 0.5))
            norm = tf + self.K1 * (1.0 - self.B + self.B * self.doc_len[docs] / self.avgdl)
            out[docs] += idf * tf * (self.K1 + 1.0) / norm
        return out
