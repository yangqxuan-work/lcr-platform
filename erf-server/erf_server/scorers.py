from __future__ import annotations

import re
from typing import Dict, List, Optional

import numpy as np

from .bm25 import Bm25Index, bigram_keys, bigram_text
from .config import Config
from .evidence import DocScore, InstanceScore
from .segment import segment_text

_ALNUM = re.compile(r"[一-鿿A-Za-z0-9]")


class Scorer:
    name = "base"
    weights_loaded = False
    label = ""
    evidence_scale = ""
    capabilities: Dict[str, bool] = {}

    def engine(self) -> Dict:
        return {
            "scorer": self.name,
            "weights_loaded": self.weights_loaded,
            "label": self.label,
            "evidence_scale": self.evidence_scale,
            "capabilities": self.capabilities,
        }

    def prepare_query(self, text: str):  # pragma: no cover - interface
        raise NotImplementedError

    def score_doc(self, qctx, doc_id: str, text: str, lam: float, with_tokens: bool = False,
                  full: bool = False) -> DocScore:  # pragma: no cover
        raise NotImplementedError

    def score_docs(self, qctx, items: List[tuple], lam: float, with_tokens: bool = False,
                   full: bool = False) -> List[DocScore]:
        return [self.score_doc(qctx, d, t, lam, with_tokens, full) for d, t in items]

    def health(self) -> Dict:
        return {}


class LexicalScorer(Scorer):
    """词面演示打分器：逐实例的 idf 加权字符 bigram 余弦。没有任何学习成分，也没有负向证据通道。
    ERF 权重到位前让原型跑通；界面按 engine 字段标注，不冒充 ERF。"""

    name = "lexical"
    weights_loaded = False
    label = "词面演示打分器（ERF 权重未加载）"
    evidence_scale = "lexical_cosine_0_1"
    capabilities = {"conflict_channel": False, "opinion": False, "token_attention": False, "highlights": True}

    def __init__(self, cfg: Config, bm25: Bm25Index):
        self.cfg, self.bm25 = cfg, bm25
        self.K = cfg.K
        self.selection = "prefix" if cfg.lexical_selection == "prefix" else "best_match"

    def prepare_query(self, text: str) -> Dict:
        qk = np.unique(bigram_keys(text))
        idf = self.bm25.idf(qk) if len(qk) else np.zeros(0)
        return {"keys": qk, "idf2": idf * idf, "mass2": float((idf * idf).sum()), "idf": idf}

    def _cosine(self, qctx: Dict, text: str):
        ik = np.unique(bigram_keys(text))
        if len(ik) == 0 or qctx["mass2"] <= 0:
            return 0.0, np.zeros(0, dtype=np.int64), np.zeros(0)
        iidf = self.bm25.idf(ik)
        pos = np.searchsorted(qctx["keys"], ik)
        pos = np.minimum(pos, len(qctx["keys"]) - 1)
        shared = qctx["keys"][pos] == ik
        num = float((iidf[shared] ** 2).sum())
        den = (qctx["mass2"] * float((iidf ** 2).sum())) ** 0.5
        return (num / den if den > 0 else 0.0), ik[shared], iidf[shared]

    def score_doc(self, qctx, doc_id: str, text: str, lam: float, with_tokens: bool = False,
                  full: bool = False) -> DocScore:
        segs = segment_text(text, self.cfg.split_mode, self.cfg.max_len_per_inst)
        sims = []
        for seg in segs:
            sim, shared_keys, shared_idf = self._cosine(qctx, seg["model_text"])
            sims.append((sim, shared_keys, shared_idf))
        if self.selection == "prefix":
            chosen = list(range(min(self.K, len(segs))))
        else:
            order = sorted(range(len(segs)), key=lambda i: (-sims[i][0], i))[: self.K]
            chosen = sorted(order)
        keep = list(range(len(segs))) if full else chosen
        total = float(sum(sims[i][0] for i in keep))
        insts: List[InstanceScore] = []
        for j, i in enumerate(keep):
            seg, (sim, keys, idf) = segs[i], sims[i]
            ak = (sim / total) if total > 0 else 1.0 / max(1, len(keep))
            inst = InstanceScore(index=j, pos=seg["pos"], text=seg["text"], start=seg["start"], end=seg["end"],
                                 e_pos=float(sim), e_neg=None, a_k=float(ak))
            if with_tokens and len(keys):
                top = np.argsort(-idf)[:20]
                inst.top_tokens = [{"token": bigram_text(int(keys[t])), "score": float(idf[t])} for t in top]
                inst.highlights = self._highlights(seg["text"], {int(k) for k in keys})
            insts.append(inst)
        top3 = sorted((sims[i][0] for i in chosen), reverse=True)[:3]
        score = float(np.mean(top3)) if top3 else 0.0
        return DocScore(doc_id=doc_id, score=score, E_pos=None, E_neg=None, instances=insts,
                        total_chars=len(text), n_instances_total=len(segs),
                        selection="full" if full else self.selection)

    @staticmethod
    def _highlights(text: str, keys: set) -> List[List[int]]:
        marks = np.zeros(len(text), dtype=bool)
        for i in range(len(text) - 1):
            a, b = text[i], text[i + 1]
            if _ALNUM.match(a) and _ALNUM.match(b) and ((ord(a) << 21) | ord(b)) in keys:
                marks[i:i + 2] = True
        out, i = [], 0
        while i < len(text):
            if marks[i]:
                j = i
                while j < len(text) and marks[j]:
                    j += 1
                out.append([i, j])
                i = j
            else:
                i += 1
        return out

    def health(self) -> Dict:
        return {"selection": self.selection}


def build_scorer(cfg: Config, bm25: Bm25Index) -> Scorer:
    mode = cfg.scorer_mode
    if mode == "lexical":
        return LexicalScorer(cfg, bm25)
    import os
    if not cfg.live and mode in ("auto", "erf"):
        from .precomputed import PrecomputedScorer, read_manifest
        if cfg.erf_weights and (os.path.isfile(cfg.erf_weights) or read_manifest(cfg.cache_dir)):
            return PrecomputedScorer(cfg)  # 预计算模式：不加载权重，也不 import torch
    have = bool(cfg.erf_weights) and os.path.exists(cfg.erf_weights) and bool(cfg.model_path) and os.path.isdir(cfg.model_path)
    if mode == "auto" and not have:
        return LexicalScorer(cfg, bm25)
    if mode not in ("auto", "erf"):
        raise ValueError(f"scorer.mode 只能是 auto/lexical/erf，收到 {mode}")
    from .erf_scorer import ErfScorer  # 惰性导入 torch；erf 模式下缺文件会直接报错
    return ErfScorer(cfg)
