import json
import os
from collections import Counter

import pytest

from erf_server.segment import segment_comma, segment_sentence, segment_text
from erf_server.store import Store, StoreError


@pytest.fixture(scope="module")
def store(cfg):
    return Store(cfg)


def test_store_counts(store):
    assert len(store.queries) == 107
    assert store.meta["n_candidate_files"] == 10718
    assert len(store.docs) == 9088
    assert Counter(q["split"] for q in store.queries_list) == {"test": 20, "eval": 9, "train": 78}
    assert all(100 <= len(p) <= 103 for p in store.pools.values())


def test_labeled_docs_inside_pools_for_eval_and_test(store):
    for q in store.queries_list:
        if q["split"] != "train":
            assert set(store.labels[q["query_id"]]) <= set(store.pools[q["query_id"]])


def test_split_matches_author_file(store, cfg):
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    path = os.path.normpath(os.path.join(root, "..", "..", "..", "ERFCode", "configs", "elcr_eval_split.json"))
    if not os.path.exists(path):
        pytest.skip("作者划分文件不在预期位置")
    sp = json.load(open(path, encoding="utf-8"))
    assert {q["query_id"] for q in store.queries_list if q["split"] == "test"} == {str(x) for x in sp["final"]}
    assert {q["query_id"] for q in store.queries_list if q["split"] == "eval"} == {str(x) for x in sp["tune"]}


def test_train_hidden_by_default(store):
    assert {q["split"] for q in store.list_queries("all", 200)} == {"eval", "test"}
    assert len(store.list_queries("all", 200)) == 29


def test_ids_are_validated(store):
    for bad in ("../etc/passwd", "1; drop", "", "99999999999999"):
        with pytest.raises(StoreError):
            store.doc(bad)
        with pytest.raises(StoreError):
            store.query(bad)


def test_segment_spans_and_newlines():
    text = "甲某于2018年8月，驾车行驶。\n乙某报警；交警到场，\n检测酒精含量。" * 3
    segs = segment_comma(text, 20)
    assert segs
    for s in segs:
        assert s["text"] == text[s["start"]:s["end"]]
        assert "\n" not in s["model_text"]
        assert s["model_text"] == s["text"].replace("\n", "")
    assert [s["pos"] for s in segs] == list(range(len(segs)))
    assert len(segment_comma(text, 20, max_instances=2)) == 2
    assert segment_comma("") == [] and segment_comma("   ") == []


def test_segment_real_docs_span_roundtrip(store):
    for doc_id in list(store.docs)[:50]:
        text = store.docs[doc_id]["ajjbqk"]
        for s in segment_comma(text, 128):
            assert s["text"] == text[s["start"]:s["end"]]
            assert len(s["model_text"]) <= 128 or "，" not in s["model_text"] and "。" not in s["model_text"]


def test_segment_sentence_matches_training_rules():
    # 期望值取自 ERFCode/core/bert_dataset1.split_text_to_instances(split_mode='sentence') 的实际输出
    cases = {
        "甲。\n乙！ 丙；": ["甲。", "乙！", "丙；"],
        "  前导空白。尾部  ": ["前导空白。", "尾部"],
        "无标点的一句话": ["无标点的一句话"],
        "甲某，驾车行驶。乙某报警；": ["甲某，驾车行驶。", "乙某报警；"],
    }
    for text, want in cases.items():
        assert [s["model_text"] for s in segment_sentence(text, 128)] == want
    assert segment_sentence("") == [] and segment_sentence("  \n ") == []


def test_segment_sentence_spans_truncation_and_cap():
    long_sentence = "甲" * 200 + "。"
    text = "短句一。\n" + long_sentence + "短句二。"
    segs = segment_sentence(text, 128)
    assert [s["pos"] for s in segs] == [0, 1, 2]
    for s in segs:
        assert s["text"] == text[s["start"]:s["end"]]
    assert len(segs[1]["model_text"]) == 128 and segs[1]["text"] == long_sentence
    assert segment_sentence(text, 128, max_instances=2)[-1]["pos"] == 1


def test_segment_text_dispatch_and_unknown_mode():
    t = "甲某，驾车行驶。乙某报警。"
    assert segment_text(t, "sentence", 128) == segment_sentence(t, 128)
    assert segment_text(t, "comma", 128) == segment_comma(t, 128)
    with pytest.raises(ValueError):
        segment_text(t, "clause", 128)


def test_segment_sentence_real_docs_span_roundtrip(store):
    for doc_id in list(store.docs)[:200]:
        text = store.docs[doc_id]["ajjbqk"]
        for s in segment_sentence(text, 128):
            assert s["text"] == text[s["start"]:s["end"]] and s["text"].strip()
            assert len(s["model_text"]) <= 128 and "\n" not in s["model_text"]
