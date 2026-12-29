from __future__ import annotations

from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from .bm25 import bigram_keys

CRIME_BONUS = 0.15  # 用户文本里直接写了某个罪名时的加分


def _stem(crime: str) -> str:
    return crime[:-1] if crime.endswith("罪") else crime


class QueryMatcher:
    """把用户写的案情对到最相近的评测案情：字符 bigram 的 TF-IDF 余弦，再加一点罪名词加分。"""

    def __init__(self, queries: List[Dict], idf: Callable[[np.ndarray], np.ndarray], min_similarity: float):
        self.min_similarity = float(min_similarity)
        self._idf = idf
        self.ids = [q["query_id"] for q in queries]
        self.stems = [[s for s in (_stem(c) for c in q.get("crime", [])) if len(s) >= 2] for q in queries]
        self.vecs = [self._vec(q["text"]) for q in queries]

    def _vec(self, text: str) -> Tuple[np.ndarray, np.ndarray]:
        keys = bigram_keys(text)
        if len(keys) == 0:
            return keys, np.zeros(0)
        uniq, cnt = np.unique(keys, return_counts=True)
        w = (1.0 + np.log(cnt)) * self._idf(uniq)
        norm = float(np.linalg.norm(w))
        return uniq, (w / norm if norm > 0 else w)

    def scores(self, text: str) -> np.ndarray:
        """用户文本对每个可见案情的相似度（含罪名加分，上限 1）。"""
        qk, qw = self._vec(text)
        out = np.zeros(len(self.ids))
        for i, (k, w) in enumerate(self.vecs):
            if len(qk) and len(k):
                _, a, b = np.intersect1d(qk, k, assume_unique=True, return_indices=True)
                out[i] = float(np.dot(qw[a], w[b]))
            if any(s in text for s in self.stems[i]):
                out[i] += CRIME_BONUS
        return np.minimum(out, 1.0)

    def match(self, text: str) -> Optional[Tuple[str, float, bool]]:
        if not self.ids:
            return None
        s = self.scores(text)
        i = int(np.argmax(s))
        sim = float(s[i])
        return self.ids[i], sim, sim >= self.min_similarity
