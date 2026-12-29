import math
import re

API = "/api/v1"
UNRELATED = ["今天天气很好，我想买一台新手机", "甲公司与乙公司签订买卖合同，乙公司未按期交货，甲公司要求赔偿违约金。",
             "公司拖欠我三个月工资，我想申请劳动仲裁。"]


def retrieve(client, **body):
    return client.post(API + "/retrieve", json=body)


def query_text(client, qid):
    return client.get(f"{API}/queries/{qid}").json()["text"]


def first_two_sentences(text):
    return "".join([s for s in re.split(r"(?<=[。！？；])", text) if s.strip()][:2])


def test_matcher_visible_queries(client):
    rt = client.app.state.rt
    qs = [q for q in rt.store.queries_list if q["split"] != "train"]
    assert len(qs) == 29 and len(rt.matcher.ids) == 29
    for q in qs:
        qid, sim, close = rt.matcher.match(q["text"])
        assert qid == q["query_id"] and sim >= 0.99 and close
        qid, sim, close = rt.matcher.match(first_two_sentences(q["text"]))
        assert qid == q["query_id"] and close
    for t in UNRELATED:
        assert rt.matcher.match(t)[2] is False


def test_retrieve_shape_and_levels(client, eval_qid):
    r = retrieve(client, query_text=query_text(client, eval_qid))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["engine"]["scorer"] == "lexical" and body["matched"]["query_id"] == eval_qid
    assert body["matched"]["close"] is True and body["matched"]["similarity"] >= 0.99 and body["matched"]["crime"]
    cands = body["candidates"]
    rt = client.app.state.rt
    assert [c["doc_id"] for c in sorted(cands, key=lambda c: c["doc_id"])] == sorted(rt.store.candidates(eval_qid))
    n = len(cands)
    assert n >= 30 and [c["rank"] for c in cands] == list(range(1, n + 1))
    scores = [c["score"] for c in cands]
    assert scores == sorted(scores, reverse=True) and scores[-1] > 0
    n_high, n_mid = math.ceil(0.2 * n), math.ceil(0.4 * n)
    levels = [c["level"] for c in cands]
    assert levels == ["high"] * n_high + ["medium"] * n_mid + ["low"] * (n - n_high - n_mid)
    if n == 30:
        assert (n_high, n_mid) == (6, 12)
    for c in cands:
        assert {"doc_id", "rank", "level", "score", "E_pos", "E_neg", "label", "meta", "top_sentence"} <= set(c)
        assert c["label"] in (0, 1, 2, 3, None) and set(c["meta"]) == {"ajName", "pjjg"}
        assert c["top_sentence"] is None or len(c["top_sentence"]["text"]) <= 80
    assert set(body["timing_ms"]) == {"match", "encode", "total"}


def test_retrieve_by_query_id_and_paraphrase(client, eval_qid):
    by_id = retrieve(client, query_id=eval_qid).json()
    assert by_id["matched"] == {"query_id": eval_qid, "crime": by_id["matched"]["crime"], "similarity": 1.0, "close": True}
    text = query_text(client, eval_qid)
    assert by_id["query_text"] == text
    short = retrieve(client, query_text=first_two_sentences(text)).json()
    assert short["matched"]["query_id"] == eval_qid and short["matched"]["close"] is True
    assert {c["doc_id"] for c in short["candidates"]} == {c["doc_id"] for c in by_id["candidates"]}


def test_retrieve_unrelated_and_empty_overlap(client):
    r = retrieve(client, query_text=UNRELATED[0]).json()
    assert r["matched"]["close"] is False and len(r["candidates"]) >= 30
    r = retrieve(client, query_text="~~~~ !!!!").json()
    assert r["matched"]["close"] is False
    assert {c["level"] for c in r["candidates"]} == {"low"} and all(c["top_sentence"] is None for c in r["candidates"])


def test_retrieve_rejects_bad_requests(client, cfg, eval_qid):
    assert retrieve(client).status_code == 422
    assert retrieve(client, query_text="   ").status_code == 422
    assert retrieve(client, query_text="盗窃", query_id=eval_qid).status_code == 422
    assert retrieve(client, query_text="盗" * (cfg.free_text_max_chars + 1)).status_code == 422
    assert retrieve(client, query_id="abc").status_code == 404
    from erf_server.store import Store

    train_q = next(q for q in Store(cfg).queries_list if q["split"] == "train")["query_id"]
    assert retrieve(client, query_id=train_q).status_code == 404


def test_top_sentence_index_matches_full_text_evidence(client, eval_qid):
    text = query_text(client, eval_qid)
    top = next(c for c in retrieve(client, query_text=text).json()["candidates"] if c["top_sentence"])
    ev = client.post(API + "/evidence", json={"doc_id": top["doc_id"], "query_text": text}).json()
    s = ev["sentences"][top["top_sentence"]["index"]]
    assert s["text"].startswith(top["top_sentence"]["text"]) and s["level"] == "high"
    assert len(ev["sentences"]) == ev["coverage"]["n_instances_total"]


def test_store_candidates_order_and_pool_fallback(client, eval_qid, monkeypatch):
    st = client.app.state.rt.store
    assert st.candidates(eval_qid) == list(st.labels[eval_qid])
    monkeypatch.setitem(st.labels, eval_qid, {})
    assert st.candidates(eval_qid) == st.pools[eval_qid][:30]
