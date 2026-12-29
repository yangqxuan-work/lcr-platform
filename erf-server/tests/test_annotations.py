import dataclasses
import importlib.util
import json
import os

import pytest
from fastapi.testclient import TestClient

from erf_server import annotations as ann
from erf_server.service import create_app
from erf_server.store import Store

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


@pytest.fixture(scope="module")
def store(cfg):
    return Store(cfg)


@pytest.fixture(scope="module")
def sample_ids(store):
    qs = store.list_queries("all", 3)
    return [d for q in qs for d in store.candidates(q["query_id"])][:25]


def test_every_item_is_an_exact_slice_of_the_source(store, sample_ids):
    tags = set()
    for doc_id in sample_ids:
        doc = store.docs[doc_id]
        a = ann.annotate(doc_id, doc)
        assert ann.validate(doc, a) == "ok" and a["reviewed"] is False and a["generator"] == ann.GENERATOR
        assert a["source_sha1"] == ann.source_sha1(doc)
        for it in a["items"]:
            assert doc[it["field"]][it["start"]:it["end"]] == it["text"] and it["text"].strip() == it["text"]
            assert it["tag"] in ann.TAGS and it["start"] < it["end"] and len(it["text"]) <= ann.MAX_SPAN + 1
            tags.add(it["tag"])
        present = {i["tag"] for i in a["items"]}
        assert not present & set(a["missing"])  # 找到的不会同时记成未见记载
        assert set(a["missing"]) <= set(ann.TAGS if a["profile"] == "injury" else ann.GENERAL_TAGS)
    assert {"参与人及行为", "事后行为", "裁判结果"} <= tags


def test_judgement_items_come_from_pjjg_and_keep_defendants_apart(store):
    doc = {"ajjbqk": "被告人甲某酒后驾驶机动车，血液中乙醇含量为180毫克/100毫升。案发后如实供述。",
           "pjjg": "被告人甲某犯危险驾驶罪，判处拘役二个月，并处罚金人民币三千元；被告人乙某犯危险驾驶罪，判处拘役一个月。如不服本判决，可在接到判决书的第二日起十日内上诉。"}
    a = ann.annotate("9", doc)
    verdicts = [i for i in a["items"] if i["tag"] == "裁判结果"]
    assert [v["subject"] for v in verdicts] == ["甲某", "乙某"] and all(v["field"] == "pjjg" for v in verdicts)
    assert "判处拘役二个月" in verdicts[0]["text"] and "乙某" not in verdicts[0]["text"]
    assert a["profile"] == "general" and "案发起因" not in a["missing"] and "伤害行为" not in a["missing"]
    facts = [i["text"] for i in a["items"] if i["tag"] == "影响比较的关键事实"]
    assert any("乙醇含量" in t for t in facts)


def test_missing_tags_are_recorded_not_invented(store):
    doc = {"ajjbqk": "被告人丙某用刀刺伤被害人，致其轻伤。", "pjjg": "被告人丙某犯故意伤害罪，判处有期徒刑一年。"}
    a = ann.annotate("8", doc)
    assert a["profile"] == "injury"
    assert set(a["missing"]) == {"案发起因", "事后行为", "影响比较的关键事实"} - {i["tag"] for i in a["items"]}
    assert "事后行为" in a["missing"] and "案发起因" in a["missing"]


def test_long_sentence_is_cut_on_clause_boundaries():
    clause = "被告人丁某在路边持刀与被害人发生争执，"
    text = clause * 30 + "持刀刺伤被害人，" + clause * 30 + "。"
    a = ann.annotate("7", {"ajjbqk": text, "pjjg": ""})
    hurt = [i for i in a["items"] if i["tag"] == "伤害行为"]
    assert hurt and all(len(i["text"]) <= ann.MAX_SPAN for i in hurt)
    assert all(text[i["start"]:i["end"]] == i["text"] for i in a["items"])


def test_validate_detects_stale_and_invalid(store, sample_ids):
    doc_id = sample_ids[0]
    doc = store.docs[doc_id]
    a = ann.annotate(doc_id, doc)
    assert ann.validate({**doc, "ajjbqk": doc["ajjbqk"] + "新增"}, a) == "stale"
    broken = json.loads(json.dumps(a))
    broken["items"][0]["text"] = broken["items"][0]["text"] + "x"
    assert ann.validate(doc, broken) == "invalid"
    broken = json.loads(json.dumps(a))
    broken["items"][0]["end"] = len(doc[broken["items"][0]["field"]]) + 5
    assert ann.validate(doc, broken) == "invalid"
    assert ann.validate(doc, {"version": 99, "items": []}) == "invalid"


def test_write_read_roundtrip_and_endpoint(cfg, store, sample_ids, tmp_path):
    good, stale, bad = sample_ids[0], sample_ids[1], sample_ids[2]
    d = str(tmp_path / "ann")
    for doc_id in (good, stale, bad):
        ann.write(d, ann.annotate(doc_id, store.docs[doc_id]))
    data = json.load(open(ann.path_for(d, stale), encoding="utf-8"))
    data["source_sha1"] = "0" * 40
    json.dump(data, open(ann.path_for(d, stale), "w", encoding="utf-8"), ensure_ascii=False)
    open(ann.path_for(d, bad), "w", encoding="utf-8").write("{not json")
    assert ann.read(d, good, store.docs[good])[0] == "ok"
    assert ann.read(d, stale, store.docs[stale])[0] == "stale"
    assert ann.read(d, bad, store.docs[bad])[0] == "invalid"
    assert ann.read(d, sample_ids[3], store.docs[sample_ids[3]])[0] == "absent"

    client = TestClient(create_app(dataclasses.replace(cfg, annotations_dir=d)))
    ok = client.get(f"/api/v1/case/{good}/annotations")
    assert ok.status_code == 200
    body = ok.json()
    assert {"doc_id", "version", "generator", "reviewed", "source_sha1", "profile", "items", "missing"} <= set(body)
    assert body["doc_id"] == good and body["reviewed"] is False and body["items"]
    gone = client.get(f"/api/v1/case/{sample_ids[3]}/annotations")
    assert gone.status_code == 404 and gone.json()["error"]["code"] == "annotations_not_found" and gone.json()["stale"] is False
    old = client.get(f"/api/v1/case/{stale}/annotations")
    assert old.status_code == 404 and old.json()["stale"] is True
    assert client.get(f"/api/v1/case/{bad}/annotations").status_code == 404
    assert client.get("/api/v1/case/99999999999/annotations").status_code == 404


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(ROOT, "scripts", name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_coverage_helpers_match_the_platform_rules():
    cov = load_script("demo_coverage")
    qs = [{"query_id": str(i), "text": f"案情{i}。", "crime": [c]} for i, c in enumerate(["盗窃罪", "盗窃罪", "诈骗罪", "", "抢劫罪"])]
    qs[0]["text"] = "第一段。\n第二段。" + "字" * 400
    got = cov.examples(qs, 10)
    assert got[0]["text"] == qs[0]["text"]
    assert [e["title"] for e in got] == ["盗窃罪", "诈骗罪", "抢劫罪", "盗窃罪"]
    assert len(cov.examples(qs, 2)) == 2
