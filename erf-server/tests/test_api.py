import json
import os

import pytest

API = "/api/v1"
FREE_TEXT = "被告人酒后驾驶机动车，血液中酒精含量超过标准，被民警当场查获，到案后如实供述。"


def post_search(client, **kw):
    body = {"mode": "benchmark", "top_k": 10}
    body.update(kw)
    r = client.post(API + "/search", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def test_health(client):
    h = client.get("/health").json()
    for k in ("status", "device", "models_loaded", "ckpt_hash", "K", "split_mode", "bm25_ready", "data_paths_ok", "engine"):
        assert k in h
    assert h["status"] == "ok" and h["bm25_ready"] and h["data_paths_ok"]
    assert h["K"] == 64 and h["split_mode"] == "sentence"
    assert h["models_loaded"] is False and h["engine"]["weights_loaded"] is False
    assert h["engine"]["scorer"] == "lexical" and "ERF 权重未加载" in h["engine"]["label"]


def test_queries_hide_train(client):
    r = client.get(API + "/queries", params={"split": "all", "limit": 200}).json()
    assert r["count"] == 29 and {q["split"] for q in r["queries"]} == {"eval", "test"}
    assert client.get(API + "/queries", params={"split": "train"}).status_code == 404
    assert client.get(API + "/queries", params={"split": "bogus"}).status_code == 400
    assert "engine" in r


def test_train_query_rejected_everywhere(client, cfg):
    from erf_server.store import Store

    train_q = next(q for q in Store(cfg).queries_list if q["split"] == "train")["query_id"]
    assert client.get(f"{API}/queries/{train_q}").status_code == 404
    assert client.post(API + "/search", json={"mode": "benchmark", "query_id": train_q}).status_code == 404
    top = client.post(API + "/search", json={"mode": "free", "query_text": FREE_TEXT}).json()["results"][0]["doc_id"]
    assert client.post(API + "/evidence", json={"doc_id": top, "query_id": train_q}).status_code == 404


def test_search_schema_and_golden(client, eval_qid, cfg):
    from erf_server.store import Store

    st = Store(cfg)
    r = post_search(client, query_id=eval_qid)
    assert r["mode"] == "benchmark" and r["query_text"] == st.query(eval_qid)["text"]
    assert r["n_pool"] == len(st.pools[eval_qid]) and r["n_scored"] == 100
    assert set(r["timing_ms"]) == {"bm25", "encode", "total"}
    assert len(r["results"]) == 10 and r["engine"]["scorer"] == "lexical"
    keys = {"rank", "bm25_rank", "rank_shift", "doc_id", "label", "score", "E_pos", "E_neg", "top_evidence", "coverage", "meta"}
    for i, row in enumerate(r["results"], start=1):
        assert keys <= set(row)
        assert row["rank"] == i and row["rank_shift"] == row["bm25_rank"] - row["rank"]
        assert 0.0 <= row["score"] <= 1.0
        assert row["doc_id"] in st.pools[eval_qid]
        assert row["label"] == st.label(eval_qid, row["doc_id"])
        assert row["E_neg"] is None and row["E_pos"] is None
        assert set(row["top_evidence"]) == {"index", "text", "e_pos"} and len(row["top_evidence"]["text"]) <= 60
        assert {"read_chars", "total_chars", "n_instances"} <= set(row["coverage"])
        assert len(row["meta"]["pjjg"]) <= 80 and row["meta"]["ajName"]
    scores = [x["score"] for x in r["results"]]
    assert scores == sorted(scores, reverse=True)
    assert sum(1 for x in r["results"] if (x["label"] or 0) >= 1) >= 6
    assert (r["results"][0]["label"] or 0) >= 2


def test_search_bounds(client, eval_qid):
    for bad in ({"pool_k": 101}, {"top_k": 51}, {"top_k": 0}, {"lambda_alpha": 0}, {"mode": "other"}):
        assert client.post(API + "/search", json={"mode": "benchmark", "query_id": eval_qid, **bad}).status_code == 422
    assert client.post(API + "/search", json={"mode": "free", "query_text": "字" * 6001}).status_code == 422
    assert client.post(API + "/search", json={"mode": "free", "query_text": "   "}).status_code == 422
    assert client.post(API + "/search", json={"mode": "benchmark"}).status_code == 422
    assert client.post(API + "/search", json={"mode": "benchmark", "query_id": "../x"}).status_code == 404
    r = post_search(client, query_id=eval_qid, pool_k=20, top_k=50)
    assert r["n_scored"] == 20 and len(r["results"]) == 20


def test_evidence_schema_spans_coverage(client, eval_qid):
    doc_id = post_search(client, query_id=eval_qid)["results"][0]["doc_id"]
    ev = client.post(API + "/evidence", json={"doc_id": doc_id, "query_id": eval_qid}).json()
    case = client.get(f"{API}/case/{doc_id}").json()
    assert ev["K"] == 64 and ev["doc_id"] == doc_id and "label" in ev
    assert len(ev["sentences"]) == ev["coverage"]["n_instances_total"] >= 1
    assert [s["index"] for s in ev["sentences"]] == list(range(len(ev["sentences"])))
    for s in ev["sentences"]:
        assert {"index", "text", "char_span", "e_pos", "e_neg", "a_k", "opinion", "top_tokens", "level", "neg_level"} <= set(s)
        a, b = s["char_span"]
        assert case["ajjbqk"][a:b] == s["text"]
        assert len(s["top_tokens"]) <= 20 and s["e_neg"] is None and s["opinion"] is None
        assert s["level"] in ("high", "medium", "low") and s["neg_level"] is None
    assert abs(sum(s["a_k"] for s in ev["sentences"]) - 1.0) < 1e-3
    cov = ev["coverage"]
    assert cov["selection"] == "full" and cov["read_chars"] == sum(s["char_span"][1] - s["char_span"][0] for s in ev["sentences"])
    assert cov["n_instances"] == len(ev["sentences"]) and cov["read_chars"] <= cov["total_chars"] == len(case["ajjbqk"])
    assert 0.0 <= ev["bag"]["score"] <= 1.0 and ev["bag"]["lam"] == 1.0
    assert set(ev) >= {"bag", "raw_summary", "top_support", "top_conflict", "sentences", "coverage"}
    assert 1 <= len(ev["top_support"]) <= 10 and ev["top_conflict"] == [] and ev["raw_summary"]["e_neg"] is None
    top = max(ev["sentences"], key=lambda s: s["e_pos"])
    assert ev["top_support"][0] == top["index"] and top["level"] == "high"
    by_idx = {s["index"]: s["e_pos"] for s in ev["sentences"]}
    assert [by_idx[i] for i in ev["top_support"]] == sorted((by_idx[i] for i in ev["top_support"]), reverse=True)
    assert 0 <= min(ev["raw_summary"]["e_pos"].values()) and ev["raw_summary"]["e_pos"]["max"] == top["e_pos"]


def test_evidence_score_matches_search(client, eval_qid):
    row = post_search(client, query_id=eval_qid)["results"][0]
    ev = client.post(API + "/evidence", json={"doc_id": row["doc_id"], "query_id": eval_qid}).json()
    assert ev["bag"]["score"] == row["score"]


def test_free_mode_and_case(client):
    r = post_search(client, mode="free", query_text=FREE_TEXT, top_k=5)
    assert r["mode"] == "free" and 1 <= len(r["results"]) <= 5 and "label" not in r["results"][0]
    assert [x["bm25_rank"] for x in r["results"]] and all(x["bm25_rank"] <= 100 for x in r["results"])
    d = client.get(f"{API}/case/{r['results'][0]['doc_id']}").json()
    assert d["ajjbqk"] and d["n_chars"] == len(d["ajjbqk"])
    assert client.get(f"{API}/case/abc").status_code == 404


def test_feedback_metrics_report(client, cfg, eval_qid):
    m = client.get(API + "/metrics").json()
    assert m["available"] is False and m["files"] == []
    ok = client.post(API + "/feedback", json={"kind": "label_suspect", "query_ref": eval_qid, "note": "标注存疑"})
    assert ok.status_code == 200 and ok.json()["ok"] is True
    assert client.post(API + "/feedback", json={"kind": "nope", "query_ref": "x"}).status_code == 422
    assert client.post(API + "/feedback", json={"kind": "useful", "query_ref": "a b\n"}).status_code == 422
    lines = [json.loads(x) for f in os.listdir(cfg.feedback_dir) for x in open(os.path.join(cfg.feedback_dir, f), encoding="utf-8")]
    assert len(lines) == 1 and lines[0]["kind"] == "label_suspect" and lines[0]["weights_loaded"] is False
    with open(os.path.join(cfg.eval_dir, "run1.json"), "w", encoding="utf-8") as f:
        json.dump({"note": "fixture"}, f)
    m = client.get(API + "/metrics").json()
    assert m["available"] is True and m["files"][0]["data"] == {"note": "fixture"}
    os.remove(os.path.join(cfg.eval_dir, "run1.json"))
    page = client.get(API + "/report", params={"query_id": eval_qid, "top_k": 3})
    assert page.status_code == 200 and "text/html" in page.headers["content-type"]
    assert "词面演示打分器（ERF 权重未加载）" in page.text and "http://" not in page.text and "https://" not in page.text
    assert client.get(API + "/report", params={"q": "<script>alert(1)</script>"}).text.count("<script>") == 0
