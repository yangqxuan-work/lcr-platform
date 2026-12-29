from __future__ import annotations

import hashlib
import os
import time
import warnings
from typing import Dict, List, Optional, Tuple

import numpy as np

from .bm25 import Bm25Index
from .cache import ResultCache, engine_fingerprint
from .config import Config
from .evidence import DocScore, opinion, raw_summary
from .marks import MarkBook
from .matcher import QueryMatcher
from .precomputed import precomputed_miss
from .scorers import Scorer, build_scorer
from .store import Store, StoreError


def clip(text: str, n: int) -> str:
    return text if len(text) <= n else text[:n]


def level_of(v: Optional[float], mx: float) -> str:
    """证据相对本篇最大值分档：≥0.75 high，≥0.4 medium，其余 low；最大值为 0 时一律 low。"""
    if v is None or mx <= 0:
        return "low"
    r = v / mx
    return "high" if r >= 0.75 else "medium" if r >= 0.4 else "low"


def r6(x: Optional[float]) -> Optional[float]:
    return None if x is None else round(float(x), 6)


def summary6(values: List[float]) -> Optional[Dict]:
    s = raw_summary(values)
    return None if s is None else {k: round(v, 6) for k, v in s.items()}


def ms(t0: float, t1: float) -> float:
    return round((t1 - t0) * 1000.0, 2)


class Retriever:
    """召回（BM25）+ 重排（scorer）。无状态请求，状态只有库、索引和打分器。"""

    def __init__(self, cfg: Config, scorer: Optional[Scorer] = None):
        self.cfg = cfg
        self.store = Store(cfg)
        ids, docs = self.store.doc_ids, self.store.docs
        self.bm25 = Bm25Index.load_or_build(
            cfg.bm25_cache_dir, ids, lambda: [docs[d]["ajjbqk"] for d in ids], [docs[d]["n_chars"] for d in ids]
        )
        self.scorer = scorer or build_scorer(cfg, self.bm25)
        self.allow_train = os.environ.get("ERF_ALLOW_TRAIN") == "1"
        self.marks = MarkBook(cfg.marks_dir, docs)
        # 有句子级打标的案情都可以被匹配（含训练集）；其余按原规则只开放 eval/test。
        visible = [q for q in self.store.queries_list
                   if self.allow_train or q["split"] != "train" or self.marks.has_ranking(q["query_id"])]
        self.matcher = QueryMatcher(visible, self.bm25.idf, cfg.match_min_similarity)
        self.cache = ResultCache(cfg.cache_dir, cfg.cache_enabled)
        if cfg.warmup_forward and hasattr(self.scorer, "warmup"):
            try:
                self.scorer.warmup()
            except Exception as exc:  # 预热只是提速，失败不影响服务
                warnings.warn(f"模型预热失败：{exc}")

    def require_live(self) -> None:
        """retrieve.live=false 时一律不实时打分：缓存里没有就直接回 409，不让没有 GPU 的机器卡几分钟。"""
        if not self.cfg.live:
            raise precomputed_miss()

    def cache_info(self) -> Dict:
        h = self.scorer.health() or {}
        fp = self.fingerprint(self.cfg.lam)
        return {"enabled": self.cache.enabled, "entries": self.cache.entries(),
                "fingerprint": hashlib.sha1(fp.encode("utf-8")).hexdigest()[:12], "ckpt_hash": h.get("ckpt_hash"),
                "ckpt_source": h.get("ckpt_source", "file" if h.get("ckpt_hash") else "none"),
                "K": self.cfg.K, "split_mode": self.cfg.split_mode, "lam": self.cfg.lam}

    def fingerprint(self, lam: float) -> str:
        """缓存键里的引擎指纹：任何会改变打分结果的东西都要在这里。"""
        c = self.cfg
        ckpt = (self.scorer.health() or {}).get("ckpt_hash") or ""
        selection = c.lexical_selection if self.scorer.name == "lexical" else ""
        docs_file = os.path.join(c.store_dir, "docs.json")
        store_size = os.path.getsize(docs_file) if os.path.exists(docs_file) else 0
        return engine_fingerprint(self.scorer.name, ckpt, selection, c.split_mode, c.K, c.max_len_per_inst,
                                  c.query_max_char, c.max_len, c.tau, repr(float(lam)), len(self.store.doc_ids), store_size)

    def resolve(self, query_id: Optional[str], query_text: Optional[str]) -> Tuple[Optional[str], str]:
        if query_id not in (None, ""):
            q = self.store.query(str(query_id))
            if q["split"] == "train" and not self.allow_train:
                raise StoreError(404, "query_not_found", f"没有这个查询：{str(query_id)[:20]}")
            return q["query_id"], q["text"]
        text = (query_text or "").strip()
        if not text:
            raise StoreError(422, "empty_query", "需要 query_id 或 query_text")
        if len(text) > self.cfg.free_text_max_chars:
            raise StoreError(422, "query_too_long", f"自由文本最多 {self.cfg.free_text_max_chars} 字")
        return None, text

    def case(self, doc_id: str) -> Dict:
        d = self.store.doc(doc_id)
        return {"doc_id": str(doc_id), "ajName": d["ajName"], "ajjbqk": d["ajjbqk"], "pjjg": d["pjjg"],
                "cpfxgc": self.store.reasoning(doc_id), "qw": self.store.full_text(doc_id), "n_chars": d["n_chars"]}

    def search(self, mode: str, query_id: Optional[str], query_text: Optional[str],
               pool_k: int, top_k: int, lam: float) -> Dict:
        t0 = time.perf_counter()
        if mode == "benchmark":
            if not query_id:
                raise StoreError(422, "missing_query_id", "benchmark 模式需要 query_id")
            qid, text = self.resolve(query_id, None)
        else:
            qid, text = self.resolve(None, query_text)
        pool_k, top_k = min(pool_k, self.cfg.pool_k_max), min(top_k, self.cfg.top_k_max)
        sc = self.bm25.scores(text)
        if mode == "benchmark":
            cand = self.store.pool(qid)
            order = np.argsort(-sc[np.array([self.bm25.doc_pos[d] for d in cand])], kind="stable")
            pool, n_pool = [cand[i] for i in order][:pool_k], len(cand)
        else:
            k = min(pool_k, int((sc > 0).sum()))
            if k == 0:
                pool = []
            else:
                top = np.argpartition(-sc, k - 1)[:k]
                top = top[np.argsort(-sc[top], kind="stable")]
                pool = [self.bm25.doc_ids[i] for i in top]
            n_pool = len(pool)
        self.require_live()
        qctx = self.scorer.prepare_query(text)
        t1 = time.perf_counter()
        scored = self.scorer.score_docs(qctx, [(d, self.store.docs[d]["ajjbqk"]) for d in pool], lam, False)
        t2 = time.perf_counter()
        ranked = sorted(enumerate(scored), key=lambda p: (-p[1].score, p[0]))
        results: List[Dict] = []
        for rank, (bpos, ds) in enumerate(ranked[:top_k], start=1):
            results.append(self._row(rank, bpos + 1, ds, qid if mode == "benchmark" else None))
        return {"mode": mode, "query_id": qid, "query_text": text, "n_pool": n_pool, "n_scored": len(scored),
                "pool_k": pool_k, "top_k": top_k, "lam": lam, "results": results,
                "timing_ms": {"bm25": ms(t0, t1), "encode": ms(t1, t2), "total": ms(t0, time.perf_counter())}}

    def _row(self, rank: int, bm25_rank: int, ds: DocScore, qid: Optional[str]) -> Dict:
        doc = self.store.docs[ds.doc_id]
        row: Dict = {"rank": rank, "bm25_rank": bm25_rank, "rank_shift": bm25_rank - rank, "doc_id": ds.doc_id}
        if qid is not None:
            row["label"] = self.store.label(qid, ds.doc_id)
        row.update({"score": r6(ds.score), "E_pos": r6(ds.E_pos), "E_neg": r6(ds.E_neg)})
        ti = ds.top_index()
        top = ds.instances[ti] if ti >= 0 else None
        row["top_evidence"] = None if top is None else {"index": top.pos, "text": clip(top.text, 60), "e_pos": r6(top.e_pos)}
        row["coverage"] = ds.coverage()
        row["meta"] = {"ajName": doc["ajName"], "pjjg": clip(doc["pjjg"] or "", 80)}
        return row

    def _hydrate_candidates(self, payload: Dict) -> Dict:
        """缓存里的旧条目可能保存过短裁判结果，返回前用本地文书全文补齐。"""
        candidates = []
        for row in payload.get("candidates", []):
            doc = self.store.docs.get(str(row.get("doc_id")))
            if doc is None:
                candidates.append(row)
                continue
            meta = dict(row.get("meta") or {})
            meta["ajName"] = doc.get("ajName", "")
            meta["pjjg"] = doc.get("pjjg", "") or ""
            candidates.append({**row, "meta": meta})
        return {**payload, "candidates": candidates}

    def retrieve(self, query_text: Optional[str], query_id: Optional[str]) -> Dict:
        """用户案情 → 最相近的评测案情 → 它的候选案例，按案情相关度排序并分档。"""
        t0 = time.perf_counter()
        has_text, has_id = bool((query_text or "").strip()), query_id not in (None, "")
        if has_text == has_id:
            raise StoreError(422, "bad_retrieve_request", "query_text 和 query_id 必须二选一")
        if has_id:
            qid, text = self.resolve(query_id, None)
            sim, close = 1.0, True
        else:
            _, text = self.resolve(None, query_text)
            hit = self.matcher.match(text)
            if hit is None:
                raise StoreError(404, "query_not_found", "案情库里没有可匹配的案情")
            qid, sim, close = hit
        t1 = time.perf_counter()
        bench_text = self.store.query(qid)["text"]
        if self.marks.has_ranking(qid):
            out = self._retrieve_marked(qid, text, sim, close, t0, t1)
            out["served_from"] = "cache_exact" if bench_text == text else "cache_reused"
            return self._hydrate_candidates(out)
        fp = self.fingerprint(self.cfg.lam)
        served = "cache_exact"
        hit = self.cache.get("retrieve", fp, text)
        if hit is None and has_text and close and self.cfg.reuse_cached_ranking:
            if bench_text != text:
                hit = self.cache.get("retrieve", fp, bench_text)
                served = "cache_reused"
        if hit is not None:
            hit["served_from"] = served
            hit["query_text"] = text
            hit["matched"] = self._matched(qid, sim, close)
            hit["timing_ms"] = {"match": ms(t0, t1), "total": ms(t0, time.perf_counter()), "cached": True}
            return self._with_key_sentences(self._hydrate_candidates(hit), qid)
        self.require_live()
        out = self._retrieve_live(qid, text, sim, close, t0, t1)
        self.cache.put("retrieve", fp, text, out)
        out["served_from"] = "live"
        return self._with_key_sentences(self._hydrate_candidates(out), qid)

    def _with_key_sentences(self, payload: Dict, qid: str) -> Dict:
        """给每个候选附上句子级关键句（有打标时）。"""
        rows = []
        for row in payload.get("candidates", []):
            sents = self.marks.sentences(qid, str(row.get("doc_id")))
            rows.append({**row, "key_sentences": sents} if sents else row)
        return {**payload, "candidates": rows}

    def _retrieve_marked(self, qid: str, text: str, sim: float, close: bool, t0: float, t1: float) -> Dict:
        """按句子级打标的整篇得分排序（与 _retrieve_live 同一套：得分高者在前），分档也同：前 1/5 高度相关，接着 2/5 相关，其余可参考。"""
        book = self.marks.ranking(qid) or {}
        cand = self.store.candidates(qid)
        # 没有打标的候选排在最后（得分记为 -1，低于任何真实得分）。
        unmarked = {d: {"score": -1.0, "E_pos": 0.0, "E_neg": 0.0, "sentences": []} for d in cand if d not in book}
        info = {**book, **unmarked}
        order = sorted(range(len(cand)), key=lambda i: (-info[cand[i]]["score"], i))
        n = len(order)
        n_high, n_mid = -(-n // 5), -(-2 * n // 5)
        rows: List[Dict] = []
        for rank, i in enumerate(order, start=1):
            doc_id = cand[i]
            m = info[doc_id]
            doc = self.store.docs[doc_id]
            level = "high" if rank <= n_high else "medium" if rank <= n_high + n_mid else "low"
            if m["score"] < 0:
                level = "low"
            sents = m["sentences"]
            support = [s for s in sents if s.get("stance") == "support"]
            top = max(support, key=lambda s: s["strength"]) if support else None
            rows.append({"doc_id": doc_id, "rank": rank, "level": level, "score": round(m["score"], 6),
                         "E_pos": round(m["E_pos"], 6), "E_neg": round(m["E_neg"], 6),
                         "label": self.store.label(qid, doc_id),
                         "meta": {"ajName": doc["ajName"], "pjjg": clip(doc["pjjg"] or "", 120)},
                         "top_sentence": {"index": 0, "text": clip(top["text"], 80)} if top else None,
                         **({"key_sentences": sents} if sents else {})})
        return {"query_text": text, "matched": self._matched(qid, sim, close), "candidates": rows,
                "timing_ms": {"match": ms(t0, t1), "total": ms(t0, time.perf_counter()), "cached": True}}

    def _matched(self, qid: str, sim: float, close: bool) -> Dict:
        return {"query_id": qid, "crime": list(self.store.query(qid)["crime"]),
                "similarity": round(sim, 4), "close": bool(close)}

    def _retrieve_live(self, qid: str, text: str, sim: float, close: bool, t0: float, t1: float) -> Dict:
        cand = self.store.candidates(qid)
        scored = self.scorer.score_docs(self.scorer.prepare_query(text),
                                        [(d, self.store.docs[d]["ajjbqk"]) for d in cand], self.cfg.lam, False)
        t2 = time.perf_counter()
        ranked = sorted(enumerate(scored), key=lambda p: (-p[1].score, p[0]))
        n = len(ranked)
        n_high, n_mid = -(-n // 5), -(-2 * n // 5)
        rows: List[Dict] = []
        for rank, (_, ds) in enumerate(ranked, start=1):
            level = "low" if ds.score <= 0 else "high" if rank <= n_high else "medium" if rank <= n_high + n_mid else "low"
            ti = ds.top_index()
            top = ds.instances[ti] if ti >= 0 and ds.instances[ti].e_pos > 0 else None
            doc = self.store.docs[ds.doc_id]
            rows.append({"doc_id": ds.doc_id, "rank": rank, "level": level, "score": r6(ds.score),
                         "E_pos": r6(ds.E_pos), "E_neg": r6(ds.E_neg), "label": self.store.label(qid, ds.doc_id),
                         "meta": {"ajName": doc["ajName"], "pjjg": clip(doc["pjjg"] or "", 120)},
                         "top_sentence": None if top is None else {"index": top.pos, "text": clip(top.text, 80)}})
        return {"query_text": text,
                "matched": self._matched(qid, sim, close),
                "candidates": rows,
                "timing_ms": {"match": ms(t0, t1), "encode": ms(t1, t2), "total": ms(t0, time.perf_counter())}}

    def evidence(self, doc_id: str, query_id: Optional[str], query_text: Optional[str], lam: float) -> Dict:
        doc = self.store.doc(doc_id)
        qid, text = self.resolve(query_id, query_text)
        t0 = time.perf_counter()
        fp = self.fingerprint(lam)
        served = "cache_exact"
        hit = self.cache.get("evidence", fp, str(doc_id), text)
        if hit is None and qid is None and self.cfg.reuse_cached_ranking:
            matched = self.matcher.match(text)
            if matched is not None and matched[2]:
                bench_text = self.store.query(matched[0])["text"]
                if bench_text != text:
                    hit = self.cache.get("evidence", fp, str(doc_id), bench_text)
                    served = "cache_reused"
        if hit is not None:
            hit["served_from"] = served
            hit["query_text"], hit["query_id"] = text, qid
            hit.pop("label", None)
            if qid is not None:
                hit["label"] = self.store.label(qid, str(doc_id))
            hit["timing_ms"] = {"encode": 0.0, "cached": True}
            return hit
        self.require_live()
        out = self._evidence_live(doc, doc_id, qid, text, lam, t0)
        self.cache.put("evidence", fp, str(doc_id), text, out)
        out["served_from"] = "live"
        return out

    def _evidence_live(self, doc: Dict, doc_id: str, qid: Optional[str], text: str, lam: float, t0: float) -> Dict:
        ds = self.scorer.score_doc(self.scorer.prepare_query(text), str(doc_id), doc["ajjbqk"], lam,
                                   with_tokens=True, full=True)
        t1 = time.perf_counter()
        has_neg = all(i.e_neg is not None for i in ds.instances) and bool(ds.instances)
        mx_pos = max((i.e_pos for i in ds.instances), default=0.0)
        mx_neg = max((i.e_neg for i in ds.instances), default=0.0) if has_neg else 0.0
        sentences = []
        for i in ds.instances:
            s = {"index": i.index, "text": i.text, "char_span": [i.start, i.end], "e_pos": r6(i.e_pos),
                 "e_neg": r6(i.e_neg), "a_k": r6(i.a_k),
                 "opinion": None if i.e_neg is None else {k: r6(v) for k, v in opinion(i.e_pos, i.e_neg, lam).items()},
                 "top_tokens": [{"token": t["token"], "score": r6(t["score"])} for t in i.top_tokens[:20]],
                 "level": level_of(i.e_pos, mx_pos),
                 "neg_level": level_of(i.e_neg, mx_neg) if has_neg else None}
            if i.highlights:
                s["highlights"] = i.highlights
            sentences.append(s)
        by_pos = [i.index for i in sorted(ds.instances, key=lambda i: -i.e_pos) if i.e_pos > 0][:10]
        by_neg = [i.index for i in sorted(ds.instances, key=lambda i: -(i.e_neg or 0.0))[:3]] if has_neg else []
        out: Dict = {"doc_id": str(doc_id), "query_id": qid, "query_text": text, "K": self.cfg.K,
                     "coverage": ds.coverage(), "sentences": sentences,
                     "bag": {"E_pos": r6(ds.E_pos), "E_neg": r6(ds.E_neg), "score": r6(ds.score), "lam": lam},
                     "raw_summary": {"e_pos": summary6([i.e_pos for i in ds.instances]),
                                     "e_neg": summary6([i.e_neg for i in ds.instances]) if has_neg else None},
                     "top_support": by_pos, "top_conflict": by_neg,
                     "meta": {"ajName": doc["ajName"], "pjjg": clip(doc["pjjg"] or "", 80)},
                     "timing_ms": {"encode": ms(t0, t1)}}
        if qid is not None:
            out["label"] = self.store.label(qid, str(doc_id))
        return out
