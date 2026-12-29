"""句子级打标（tools/mark-key-sentences.ts 生成，marks/<query_id>.json，version 2）。

每篇候选有：整篇评分 doc_pos / doc_neg 及 ERF 式的 E⁺、E⁻、score；以及关键句列表。
每句有原文区间（Unicode 码点，text == ajjbqk[start:end]）、事实类别、支持相似的强度 support 和差异强度 conflict（都已归一化到
本篇最大值，0–1）。对不上原文的句子丢掉；原文哈希变了整篇作废。

没有打标文件的案情，退回 demo/sentence-marks.json 里的旧标注：只有关键句，没有得分，不参与排序。
"""
from __future__ import annotations

import glob
import hashlib
import json
import os
from typing import Dict, List, Optional

VERSION = 2
LEGACY_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "demo", "sentence-marks.json")


def _sha1(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()


def _num(value, default: float = 0.0) -> float:
    try:
        x = float(value)
    except (TypeError, ValueError):
        return default
    return x if x == x and x not in (float("inf"), float("-inf")) else default


def _valid_sentences(items, facts: str, version2: bool) -> List[Dict]:
    out = []
    for it in items or []:
        try:
            start, end, text = int(it["start"]), int(it["end"]), str(it["text"])
        except (KeyError, TypeError, ValueError):
            continue
        if not (0 <= start < end <= len(facts)) or facts[start:end] != text:
            continue
        aspect = it.get("aspect") if isinstance(it.get("aspect"), str) else None
        row = {"start": start, "end": end, "text": text, "aspect": aspect}
        if version2:
            support = min(1.0, max(0.0, _num(it.get("support"))))
            conflict = min(1.0, max(0.0, _num(it.get("conflict"))))
            # 与 ERF 的口径一致：相似和差异取较强的一方作为这句的立场和强度。
            row.update({"stance": "conflict" if conflict > support else "support",
                        "strength": round(max(support, conflict), 4)})
        out.append(row)
    out.sort(key=lambda s: s["start"])
    return out


class MarkBook:
    def __init__(self, directory: str, docs: Dict[str, Dict], legacy_path: str = LEGACY_PATH):
        # qid -> doc_id -> {score, E_pos, E_neg, sentences}
        self.ranked: Dict[str, Dict[str, Dict]] = {}
        self.legacy: Dict[str, Dict[str, List[Dict]]] = {}
        for path in sorted(glob.glob(os.path.join(directory, "*.json"))) if directory else []:
            try:
                with open(path, encoding="utf-8") as f:
                    data = json.load(f)
            except (OSError, ValueError):
                continue
            if not isinstance(data, dict) or data.get("version") != VERSION:
                continue  # 旧版本（没有证据值）不用，整份等重标
            qid = str(data.get("query_id", ""))
            book: Dict[str, Dict] = {}
            for doc_id, cand in (data.get("candidates") or {}).items():
                facts = (docs.get(str(doc_id)) or {}).get("ajjbqk") or ""
                if not facts or cand.get("source_sha1") != _sha1(facts):
                    continue
                book[str(doc_id)] = {
                    "score": _num(cand.get("score"), 0.5),
                    "E_pos": _num(cand.get("E_pos"), 1.0),
                    "E_neg": _num(cand.get("E_neg"), 1.0),
                    "sentences": _valid_sentences(cand.get("sentences"), facts, True),
                }
            if qid and book:
                self.ranked[qid] = book
        if legacy_path and os.path.exists(legacy_path):
            with open(legacy_path, encoding="utf-8") as f:
                raw = json.load(f)
            for qid, per_doc in raw.items():
                self.legacy[str(qid)] = {
                    str(d): _valid_sentences(items, (docs.get(str(d)) or {}).get("ajjbqk") or "", False)
                    for d, items in per_doc.items()
                }

    def has_ranking(self, qid: str) -> bool:
        return qid in self.ranked

    def ranking(self, qid: str) -> Optional[Dict[str, Dict]]:
        return self.ranked.get(qid)

    def sentences(self, qid: str, doc_id: str) -> List[Dict]:
        book = self.ranked.get(qid)
        if book is not None:
            return list((book.get(doc_id) or {}).get("sentences", []))
        return list((self.legacy.get(qid) or {}).get(doc_id, []))

    def info(self) -> Dict:
        return {"queries_ranked": len(self.ranked), "queries_legacy": len(self.legacy)}
