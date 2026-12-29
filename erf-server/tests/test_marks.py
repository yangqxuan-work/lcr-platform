import dataclasses
import hashlib
import json

from erf_server.marks import MarkBook
from erf_server.retrieval import Retriever


def _sha1(t):
    return hashlib.sha1(t.encode("utf-8")).hexdigest()


def _write_marks(dirpath, store, qid):
    """写一份 v2 打标：每篇一句关键句；最后一篇的原文哈希故意写错，应当被丢掉。"""
    cands = store.candidates(qid)
    out = {}
    for i, d in enumerate(cands):
        facts = store.docs[d]["ajjbqk"]
        first = facts.find("。") + 1 or len(facts)
        sent = facts[:first].strip()
        start = facts.index(sent)
        support, conflict = (0.8, 0.1) if i % 2 == 0 else (0.1, 0.6)
        out[d] = {
            "source_sha1": _sha1(facts), "doc_pos": 5, "doc_neg": 5,
            "E_pos": 1.0, "E_neg": 1.0, "score": round(1 - i / (len(cands) + 1), 6), "truncated": False,
            "sentences": [
                {"start": start, "end": start + len(sent), "text": sent, "aspect": "犯罪行为", "pos": 7, "neg": 0,
                 "e_pos": 2.0, "e_neg": 1.0, "support": support, "conflict": conflict},
                {"start": 0, "end": 3, "text": "对不上", "aspect": "犯罪行为", "pos": 9, "neg": 0,
                 "e_pos": 1.0, "e_neg": 1.0, "support": 1.0, "conflict": 0.0},
            ],
        }
    stale = cands[-1]
    out[stale]["source_sha1"] = "0" * 40
    (dirpath / f"{qid}.json").write_text(json.dumps({"query_id": qid, "version": 2, "candidates": out}, ensure_ascii=False), encoding="utf-8")
    return stale


def test_markbook_validates_spans_hash_and_version(client, tmp_path):
    store = client.app.state.rt.store
    qid = next(q["query_id"] for q in store.queries_list if q["split"] == "train")
    stale = _write_marks(tmp_path, store, qid)
    book = MarkBook(str(tmp_path), store.docs, legacy_path="")
    assert book.has_ranking(qid) and stale not in book.ranking(qid)
    for d, m in book.ranking(qid).items():
        assert len(m["sentences"]) == 1
        s = m["sentences"][0]
        assert store.docs[d]["ajjbqk"][s["start"]:s["end"]] == s["text"]
        assert s["stance"] in ("support", "conflict") and 0 <= s["strength"] <= 1
    (tmp_path / "old.json").write_text(json.dumps({"query_id": "x", "candidates": {}}), encoding="utf-8")
    assert MarkBook(str(tmp_path), store.docs, legacy_path="").has_ranking("x") is False


def test_marked_train_query_ranked_by_score_and_tiered_like_erf(cfg, client, tmp_path):
    store = client.app.state.rt.store
    qid = next(q["query_id"] for q in store.queries_list if q["split"] == "train")
    stale = _write_marks(tmp_path, store, qid)
    rt = Retriever(dataclasses.replace(cfg, marks_dir=str(tmp_path), live=False), scorer=client.app.state.rt.scorer)
    assert qid in rt.matcher.ids and len(rt.matcher.ids) == 30
    got = rt.retrieve(store.query(qid)["text"], None)
    assert got["matched"]["query_id"] == qid and got["served_from"] == "cache_exact"
    cands = got["candidates"]
    scores = [c["score"] for c in cands[:-1]]
    assert scores == sorted(scores, reverse=True)
    n = len(cands)
    n_high, n_mid = -(-n // 5), -(-2 * n // 5)
    assert [c["level"] for c in cands] == ["high"] * n_high + ["medium"] * n_mid + ["low"] * (n - n_high - n_mid)
    assert cands[-1]["doc_id"] == stale and "key_sentences" not in cands[-1]
    key = cands[0]["key_sentences"][0]
    assert set(key) == {"start", "end", "text", "aspect", "stance", "strength"}
