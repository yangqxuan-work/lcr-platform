import dataclasses
import hashlib
import json
import os

import pytest
from fastapi.testclient import TestClient

from erf_server import precomputed
from erf_server.cache import ResultCache
from erf_server.config import load_config
from erf_server.precomputed import PrecomputedScorer, resolve_ckpt, write_manifest
from erf_server.retrieval import Retriever
from erf_server.scorers import LexicalScorer, build_scorer
from erf_server.service import create_app
from erf_server.store import StoreError


def first_two(text):
    import re

    return "".join([s for s in re.split(r"(?<=[。！？；])", text) if s.strip()][:2])


@pytest.fixture(scope="module")
def live_rt(cfg, tmp_path_factory):
    c = dataclasses.replace(cfg, cache_enabled=True, cache_dir=str(tmp_path_factory.mktemp("pc0")), reuse_cached_ranking=True)
    return Retriever(c)


@pytest.fixture()
def rt(live_rt, tmp_path):
    live_rt.cache = ResultCache(str(tmp_path / "cache"), True)
    live_rt.cfg = dataclasses.replace(live_rt.cfg, live=True, reuse_cached_ranking=True)
    return live_rt


@pytest.fixture(scope="module")
def qid(live_rt):
    return live_rt.store.list_queries("eval", 1)[0]["query_id"]


def test_served_from_is_exact_for_each_path(rt, qid):
    bench = rt.store.query(qid)["text"]
    first = rt.retrieve(None, qid)
    assert first["served_from"] == "live"
    assert rt.retrieve(None, qid)["served_from"] == "cache_exact"
    assert rt.retrieve(bench, None)["served_from"] == "cache_exact"
    typed = first_two(bench)
    reused = rt.retrieve(typed, None)
    assert typed != bench and reused["served_from"] == "cache_reused"
    assert reused["candidates"] == first["candidates"]
    assert reused["query_text"] == typed


def test_evidence_served_from(rt, qid):
    doc = rt.retrieve(None, qid)["candidates"][0]["doc_id"]
    assert rt.evidence(doc, qid, None, 1.0)["served_from"] == "live"
    assert rt.evidence(doc, qid, None, 1.0)["served_from"] == "cache_exact"
    typed = first_two(rt.store.query(qid)["text"])
    assert rt.evidence(doc, None, typed, 1.0)["served_from"] == "cache_reused"
    assert rt.evidence(doc, None, rt.store.query(qid)["text"], 1.0)["served_from"] == "cache_exact"


def test_live_false_serves_cache_and_refuses_to_score(rt, qid):
    bench = rt.store.query(qid)["text"]
    doc = rt.retrieve(None, qid)["candidates"][0]["doc_id"]
    rt.evidence(doc, qid, None, 1.0)
    rt.cfg = dataclasses.replace(rt.cfg, live=False)
    assert rt.retrieve(None, qid)["served_from"] == "cache_exact"
    assert rt.retrieve(first_two(bench), None)["served_from"] == "cache_reused"
    assert rt.evidence(doc, qid, None, 1.0)["served_from"] == "cache_exact"
    other = rt.retrieve(None, qid)["candidates"][1]["doc_id"]
    with pytest.raises(StoreError) as err:
        rt.evidence(other, qid, None, 1.0)  # 这篇没算过
    assert (err.value.status, err.value.code) == (409, "precomputed_miss")
    with pytest.raises(StoreError) as err:
        rt.search("benchmark", qid, None, 100, 5, 1.0)
    assert err.value.code == "precomputed_miss"


def test_live_false_miss_for_unseen_text_and_live_true_recovers(rt, qid):
    typed = first_two(rt.store.query(qid)["text"])
    rt.cfg = dataclasses.replace(rt.cfg, live=False)
    with pytest.raises(StoreError) as err:
        rt.retrieve(typed, None)
    assert err.value.code == "precomputed_miss"
    rt.cfg = dataclasses.replace(rt.cfg, live=True)
    assert rt.retrieve(typed, None)["served_from"] == "live"


def test_api_returns_409_body_and_health_flags(cfg, tmp_path, qid):
    c = dataclasses.replace(cfg, cache_enabled=True, cache_dir=str(tmp_path / "c"), live=False)
    client = TestClient(create_app(c))
    r = client.post("/api/v1/retrieve", json={"query_id": qid})
    assert r.status_code == 409 and r.json()["error"]["code"] == "precomputed_miss"
    assert "暂无预计算结果" in r.json()["error"]["message"]
    health = client.get("/health").json()
    assert health["live"] is False
    assert {"fingerprint", "ckpt_hash", "K", "split_mode", "lam"} <= set(health["cache"])
    assert len(health["cache"]["fingerprint"]) == 12


def test_env_overrides_live(monkeypatch, tmp_path):
    p = tmp_path / "c.yaml"
    base = load_config()
    p.write_text("retrieve:\n  live: false\ndata:\n  store_dir: %s\n" % base.store_dir, encoding="utf-8")
    assert load_config(str(p)).live is False
    monkeypatch.setenv("ERF_LIVE", "1")
    assert load_config(str(p)).live is True
    monkeypatch.setenv("ERF_LIVE", "0")
    assert load_config(str(p)).live is False
    monkeypatch.delenv("ERF_LIVE")
    p.write_text("data:\n  store_dir: %s\n" % base.store_dir, encoding="utf-8")
    assert load_config(str(p)).live is True


def test_precomputed_scorer_hashes_file_once_and_never_scores(cfg, tmp_path, monkeypatch):
    weights = tmp_path / "w.pth"
    weights.write_bytes(b"fake-weights")
    c = dataclasses.replace(cfg, live=False, scorer_mode="auto", erf_weights=str(weights), cache_enabled=True,
                            cache_dir=str(tmp_path / "cache"))
    sc = build_scorer(c, bm25=None)
    assert isinstance(sc, PrecomputedScorer) and sc.name == "erf" and sc.weights_loaded is False
    assert sc.ckpt_hash == hashlib.sha1(b"fake-weights").hexdigest() and sc.ckpt_source == "file"
    calls = []
    monkeypatch.setattr(precomputed, "file_sha1", lambda p: calls.append(p) or "x")
    assert PrecomputedScorer(c).ckpt_hash == sc.ckpt_hash and calls == []  # 按大小和修改时间缓存
    weights.write_bytes(b"fake-weights-2")
    assert PrecomputedScorer(c).ckpt_hash == "x" and len(calls) == 1
    for call in (lambda: sc.prepare_query("x"), lambda: sc.score_docs(None, [], 1.0), lambda: sc.score_doc(None, "1", "t", 1.0)):
        with pytest.raises(StoreError) as err:
            call()
        assert err.value.status == 409


def test_manifest_stands_in_for_missing_weights(cfg, tmp_path):
    cache_dir = tmp_path / "cache"
    c = dataclasses.replace(cfg, live=False, scorer_mode="auto", erf_weights=str(tmp_path / "gone.pth"), cache_dir=str(cache_dir))
    assert resolve_ckpt(c) == ("", "none", None)
    write_manifest(str(cache_dir), "abc123", {"K": 64})
    assert json.load(open(cache_dir / "fingerprint.json", encoding="utf-8"))["ckpt_hash"] == "abc123"
    assert resolve_ckpt(c) == ("abc123", "manifest", True)
    sc = build_scorer(c, bm25=None)
    assert isinstance(sc, PrecomputedScorer) and sc.health()["ckpt_hash"] == "abc123"
    real = tmp_path / "real.pth"
    real.write_bytes(b"other")
    c2 = dataclasses.replace(c, erf_weights=str(real))
    digest, source, match = resolve_ckpt(c2)
    assert source == "file" and match is False and digest != "abc123"
