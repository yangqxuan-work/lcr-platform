import dataclasses
import gzip
import importlib.util
import os
import re

import pytest
import yaml

from erf_server.cache import ResultCache
from erf_server.retrieval import Retriever
from erf_server.scorers import LexicalScorer

UNRELATED = "甲公司与乙公司签订买卖合同，乙公司未按期交货，甲公司要求赔偿违约金。"


def first_two_sentences(text):
    return "".join([s for s in re.split(r"(?<=[。！？；])", text) if s.strip()][:2])


@pytest.fixture(scope="module")
def base_rt(cfg, tmp_path_factory):
    c = dataclasses.replace(cfg, cache_enabled=True, cache_dir=str(tmp_path_factory.mktemp("cache0")), reuse_cached_ranking=True)
    return Retriever(c)


@pytest.fixture()
def rt(base_rt, tmp_path):
    base_rt.cache = ResultCache(str(tmp_path / "cache"), True)
    base_rt.cfg.reuse_cached_ranking = True
    return base_rt


@pytest.fixture(scope="module")
def qid(base_rt):
    return base_rt.store.list_queries("eval", 1)[0]["query_id"]


def test_cache_roundtrip_miss_and_isolated_copies(tmp_path):
    c = ResultCache(str(tmp_path), True)
    assert c.get("retrieve", "fp", "案情") is None
    c.put("retrieve", "fp", "案情", {"a": [1, 2], "b": "中文"})
    got = c.get("retrieve", "fp", "案情")
    assert got == {"a": [1, 2], "b": "中文"}
    got["a"].append(3)
    assert c.get("retrieve", "fp", "案情") == {"a": [1, 2], "b": "中文"}
    assert c.get("evidence", "fp", "案情") is None and c.entries() == 1
    off = ResultCache(str(tmp_path / "off"), False)
    off.put("retrieve", "fp", "x", {"a": 1})
    assert off.get("retrieve", "fp", "x") is None and off.entries() == 0 and not (tmp_path / "off").exists()


def test_lru_is_bounded_but_disk_still_serves(tmp_path):
    c = ResultCache(str(tmp_path), True, lru_size=2)
    for i in range(5):
        c.put("evidence", "fp", f"d{i}", "q", {"i": i})
    assert len(c._lru) == 2 and c.entries() == 5
    assert c.get("evidence", "fp", "d0", "q") == {"i": 0}


def test_fingerprint_isolation(tmp_path, rt, monkeypatch):
    c = ResultCache(str(tmp_path), True)
    c.put("retrieve", "erf|ckptA", "案情", {"v": "A"})
    assert c.get("retrieve", "erf|ckptB", "案情") is None
    assert c.get("retrieve", "erf|ckptA", "案情") == {"v": "A"}
    base = rt.fingerprint(1.0)
    assert rt.fingerprint(2.0) != base
    monkeypatch.setattr(rt.scorer, "health", lambda: {"ckpt_hash": "aaa"})
    a = rt.fingerprint(1.0)
    monkeypatch.setattr(rt.scorer, "health", lambda: {"ckpt_hash": "bbb"})
    assert rt.fingerprint(1.0) != a != base
    monkeypatch.setattr(rt.cfg, "K", rt.cfg.K + 1)
    assert rt.fingerprint(1.0) != a


def test_corrupt_file_is_a_miss_and_gets_overwritten(tmp_path):
    c = ResultCache(str(tmp_path), True)
    c.put("retrieve", "fp", "案情", {"ok": 1})
    path = next(p for p in tmp_path.iterdir() if p.name.endswith(".json.gz"))
    path.write_bytes(b"not gzip at all")
    c._lru.clear()
    assert c.get("retrieve", "fp", "案情") is None
    path.write_bytes(gzip.compress(b"{broken json"))
    assert c.get("retrieve", "fp", "案情") is None
    c.put("retrieve", "fp", "案情", {"ok": 2})
    c._lru.clear()
    assert c.get("retrieve", "fp", "案情") == {"ok": 2}
    assert not [p for p in tmp_path.iterdir() if p.name.startswith(".tmp-")]


def test_retrieve_is_cached_and_identical(rt, qid):
    first = rt.retrieve(None, qid)
    assert not first["timing_ms"].get("cached") and first["served_from"] == "live"
    second = rt.retrieve(None, qid)
    assert second["timing_ms"]["cached"] is True and second["served_from"] == "cache_exact"
    drop = ("timing_ms", "served_from")
    assert {k: v for k, v in first.items() if k not in drop} == {k: v for k, v in second.items() if k not in drop}
    text = rt.store.query(qid)["text"]
    by_text = rt.retrieve(text, None)
    assert by_text["timing_ms"]["cached"] is True and by_text["candidates"] == first["candidates"]
    assert set(first) == {"query_text", "matched", "candidates", "timing_ms", "served_from"}


def test_close_text_reuses_benchmark_ranking_but_not_close_does_not(rt, qid):
    bench = rt.retrieve(None, qid)
    typed = first_two_sentences(rt.store.query(qid)["text"])
    assert typed != rt.store.query(qid)["text"]
    got = rt.retrieve(typed, None)
    assert got["timing_ms"]["cached"] is True
    assert got["query_text"] == typed and got["matched"]["query_id"] == qid and got["matched"]["close"] is True
    assert got["matched"]["similarity"] < 1.0
    assert got["candidates"] == bench["candidates"]

    rt.cfg.reuse_cached_ranking = False
    live = rt.retrieve(typed + "。", None)
    assert not live["timing_ms"].get("cached")
    rt.cfg.reuse_cached_ranking = True

    qid2, sim, close = rt.matcher.match(UNRELATED)
    assert close is False
    rt.retrieve(None, qid2)
    other = rt.retrieve(UNRELATED, None)
    assert not other["timing_ms"].get("cached") and other["matched"]["close"] is False
    assert rt.retrieve(UNRELATED, None)["timing_ms"]["cached"] is True


def test_evidence_cache_and_reuse(rt, qid):
    doc = rt.store.candidates(qid)[0]
    lam = rt.cfg.lam
    first = rt.evidence(doc, qid, None, lam)
    assert not first["timing_ms"].get("cached") and first["query_id"] == qid and "label" in first
    again = rt.evidence(doc, qid, None, lam)
    assert again["timing_ms"]["cached"] is True and again["sentences"] == first["sentences"] and again["label"] == first["label"]
    assert not rt.evidence(doc, qid, None, 2.0)["timing_ms"].get("cached")

    typed = first_two_sentences(rt.store.query(qid)["text"])
    reused = rt.evidence(doc, None, typed, lam)
    assert reused["timing_ms"]["cached"] is True
    assert reused["query_id"] is None and "label" not in reused and reused["query_text"] == typed
    assert reused["sentences"] == first["sentences"] and reused["top_support"] == first["top_support"]

    rt.cfg.reuse_cached_ranking = False
    assert not rt.evidence(doc, None, typed + "。", lam)["timing_ms"].get("cached")


def test_health_reports_cache_counts(client):
    h = client.get("/health").json()
    assert h["cache"]["enabled"] is False and h["cache"]["entries"] == 0
    assert {"fingerprint", "ckpt_hash", "ckpt_source", "K", "split_mode", "lam"} <= set(h["cache"])
    assert h["live"] is True


def test_warmup_failure_does_not_stop_startup(cfg, tmp_path):
    class Boom(LexicalScorer):
        def warmup(self):
            raise RuntimeError("设备不可用")

    c = dataclasses.replace(cfg, cache_enabled=False, warmup_forward=True)
    probe = Retriever(c)
    with pytest.warns(UserWarning, match="模型预热失败"):
        Retriever(c, scorer=Boom(c, probe.bm25))


def test_warmup_script_is_resumable(cfg, tmp_path, capsys):
    raw = yaml.safe_load(open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "config.yaml"), encoding="utf-8"))
    for k in ("store_dir", "bm25_cache_dir", "feedback_dir", "eval_dir"):
        raw["data"][k] = getattr(cfg, k)
    raw["scorer"].update({"mode": "lexical", "erf_weights": "", "model_path": ""})
    raw["cache"] = {"enabled": True, "dir": str(tmp_path / "cache")}
    conf = tmp_path / "config.yaml"
    conf.write_text(yaml.safe_dump(raw, allow_unicode=True), encoding="utf-8")
    script = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts", "warmup.py")
    spec = importlib.util.spec_from_file_location("warmup_script", script)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    args = ["--queries", "2", "--evidence", "top:3", "--config", str(conf)]
    assert mod.main(args) == 0
    first = capsys.readouterr().out
    assert "案情 2 个；新算 8 个条目，跳过已缓存 0 个" in first
    assert len([n for n in os.listdir(tmp_path / "cache") if n.endswith(".json.gz")]) == 8
    assert mod.main(args) == 0
    second = capsys.readouterr().out
    assert "新算 0 个条目，跳过已缓存 8 个" in second
    assert mod.main(["--queries", "3", "--evidence", "top:3", "--config", str(conf)]) == 0
    third = capsys.readouterr().out
    assert "案情 3 个；新算 4 个条目，跳过已缓存 8 个" in third
