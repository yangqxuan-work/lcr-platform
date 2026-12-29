from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional

import numpy as np


@dataclass
class InstanceScore:
    index: int                      # 在本次读取的 K 句包里的序号
    pos: int                        # 在全文切分里的序号
    text: str
    start: int
    end: int
    e_pos: float
    e_neg: Optional[float]
    a_k: float
    top_tokens: List[Dict] = field(default_factory=list)
    highlights: List[List[int]] = field(default_factory=list)   # 相对 text 的 [a,b)，词面打分器用


@dataclass
class DocScore:
    doc_id: str
    score: float
    E_pos: Optional[float]
    E_neg: Optional[float]
    instances: List[InstanceScore]
    total_chars: int
    n_instances_total: int
    selection: str                  # "prefix"（与模型一致取前 K 句）| "best_match"（词面打分器全文选句）

    @property
    def read_chars(self) -> int:
        return sum(i.end - i.start for i in self.instances)

    def coverage(self) -> Dict:
        return {
            "read_chars": self.read_chars,
            "total_chars": self.total_chars,
            "n_instances": len(self.instances),
            "n_instances_total": self.n_instances_total,
            "selection": self.selection,
        }

    def top_index(self) -> int:
        return int(np.argmax([i.e_pos for i in self.instances])) if self.instances else -1


def opinion(e_pos: float, e_neg: float, lam: float) -> Dict:
    """b=e/S, u=2λ/S, S=e⁺+e⁻+2λ，只用 RAW 证据；b⁺+b⁻+u≡1。"""
    s = e_pos + e_neg + 2.0 * lam
    return {"b_pos": e_pos / s, "b_neg": e_neg / s, "u": 2.0 * lam / s}


def raw_summary(values: List[float]) -> Optional[Dict]:
    if not values:
        return None
    a = np.asarray(values, dtype=np.float64)
    return {"max": float(a.max()), "min": float(a.min()), "mean": float(a.mean())}


def bag_score(E_pos: float, E_neg: float, lam: float) -> float:
    return (E_pos + lam) / (E_pos + E_neg + 2.0 * lam)
