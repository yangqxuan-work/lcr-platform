import dataclasses

import numpy as np
import pytest

torch = pytest.importorskip("torch")
transformers = pytest.importorskip("transformers")

from erf_server.erf_scorer import CheckpointMismatch, ERFModel, ErfScorer, load_weights_strict  # noqa: E402
from erf_server.scorers import LexicalScorer, build_scorer  # noqa: E402

K, L = 16, 24
WIN = 8


@pytest.fixture(scope="module")
def tiny_dir(tmp_path_factory):
    d = tmp_path_factory.mktemp("tiny_bert")
    chars = list("被告人酒后驾驶机动车血液中酒精含量超标民警当场查获如实供述一二三四五六七八九十的了在")
    vocab = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]"] + chars
    (d / "vocab.txt").write_text("\n".join(vocab), encoding="utf-8")
    torch.manual_seed(0)
    cfg = transformers.BertConfig(vocab_size=len(vocab), hidden_size=32, num_hidden_layers=2, num_attention_heads=2,
                                  intermediate_size=64, max_position_embeddings=512)
    transformers.BertModel(cfg).save_pretrained(str(d))
    transformers.BertTokenizer(str(d / "vocab.txt")).save_pretrained(str(d))
    return str(d)


@pytest.fixture(scope="module")
def model(tiny_dir):
    torch.manual_seed(1)
    return ERFModel(tiny_dir, tau=0.1).eval()


def batch(real_k, B=2, seed=0):
    g = torch.Generator().manual_seed(seed)
    ids = torch.randint(5, 40, (B, K, L), generator=g)
    mask = torch.ones(B, K, L, dtype=torch.long)
    mask[:, real_k:, :] = 0
    types = torch.zeros(B, K, L, dtype=torch.long)
    types[:, :, L // 2:] = 1
    return ids, mask, types


def test_shapes_attention_and_score_range(model):
    ids, mask, types = batch(5)
    r = model.forward_bags(ids, mask, types, lam=1.0, want_attn=True)
    assert r["E_pos"].shape == r["E_neg"].shape == r["score"].shape == (2,)
    assert r["e_pos_k"].shape == r["e_neg_k"].shape == r["a_k"].shape == (2, K)
    assert r["tok_attn"].shape == (2, K, L)
    np.testing.assert_allclose(r["a_k"].sum(1), 1.0, atol=1e-5)
    assert np.all(r["a_k"][:, 5:] == 0) and np.all(r["e_pos_k"][:, 5:] == 0) and np.all(r["e_neg_k"][:, 5:] == 0)
    assert np.all((r["score"] > 0) & (r["score"] < 1))
    assert np.all(r["e_pos_k"][:, :5] >= np.exp(-10) - 1e-6) and np.all(r["e_pos_k"][:, :5] <= np.exp(10) + 1e-3)


def test_padded_rows_cannot_change_result(model):
    ids, mask, types = batch(4)
    a = model.forward_bags(ids, mask, types)
    ids2 = ids.clone()
    ids2[:, 4:, :] = 7
    b = model.forward_bags(ids2, mask, types)
    for k in ("score", "E_pos", "E_neg", "a_k"):
        np.testing.assert_allclose(a[k], b[k], atol=1e-6)


def test_lambda_changes_score_but_not_evidence(model):
    ids, mask, types = batch(6)
    a, b = model.forward_bags(ids, mask, types, lam=0.5), model.forward_bags(ids, mask, types, lam=2.0)
    np.testing.assert_allclose(a["e_pos_k"], b["e_pos_k"], atol=1e-6)
    assert not np.allclose(a["score"], b["score"])


def test_strict_load_roundtrip_and_mismatch(model, tiny_dir, tmp_path):
    good = tmp_path / "good.pt"
    torch.save(model.state_dict(), good)
    fresh = ERFModel(tiny_dir)
    load_weights_strict(fresh, str(good))
    ids, mask, types = batch(5)
    np.testing.assert_allclose(fresh.eval().forward_bags(ids, mask, types)["score"],
                               model.forward_bags(ids, mask, types)["score"], atol=1e-6)
    wrapped = tmp_path / "wrapped.pt"
    torch.save({"state_dict": {"module." + k: v for k, v in model.state_dict().items()}}, wrapped)
    load_weights_strict(ERFModel(tiny_dir), str(wrapped))
    sd = dict(model.state_dict())
    sd.pop("R_head.0.weight")
    bad = tmp_path / "missing.pt"
    torch.save(sd, bad)
    with pytest.raises(CheckpointMismatch, match="缺 1"):
        load_weights_strict(ERFModel(tiny_dir), str(bad))
    sd = dict(model.state_dict())
    sd["unknown.w"] = torch.zeros(1)
    extra = tmp_path / "extra.pt"
    torch.save(sd, extra)
    with pytest.raises(CheckpointMismatch, match="多 1"):
        load_weights_strict(ERFModel(tiny_dir), str(extra))


def test_erf_scorer_end_to_end(cfg, model, tiny_dir, tmp_path):
    ck = tmp_path / "erf.pt"
    torch.save(model.state_dict(), ck)
    c = dataclasses.replace(cfg, scorer_mode="erf", erf_weights=str(ck), model_path=tiny_dir, device="cpu", max_len=64)
    sc = build_scorer(c, bm25=None)
    assert isinstance(sc, ErfScorer) and sc.engine()["weights_loaded"] is True and len(sc.ckpt_hash) == 40
    assert sc.engine()["capabilities"]["conflict_channel"] is True
    from erf_server.store import Store

    st = Store(cfg)
    ids = list(st.docs)[:3]
    out = sc.score_docs(sc.prepare_query("被告人酒后驾驶机动车" * 40), [(d, st.docs[d]["ajjbqk"]) for d in ids], 1.0, True)
    assert len(out) == 3
    for ds, d in zip(out, ids):
        text = st.docs[d]["ajjbqk"]
        assert ds.selection == "prefix" and 0 < len(ds.instances) <= cfg.K and 0.0 < ds.score < 1.0
        assert abs(sum(i.a_k for i in ds.instances) - 1.0) < 1e-4
        assert all(text[i.start:i.end] == i.text and i.e_neg is not None for i in ds.instances)
        assert all(len(i.top_tokens) <= 20 for i in ds.instances)
        assert abs(ds.score - (ds.E_pos + 1.0) / (ds.E_pos + ds.E_neg + 2.0)) < 1e-4
    one = sc.score_doc(sc.prepare_query("被告人酒后驾驶机动车" * 40), ids[0], st.docs[ids[0]]["ajjbqk"], 1.0)
    assert abs(one.score - out[0].score) < 1e-5


def test_full_text_windows_keep_bag_score(cfg, model, tiny_dir, tmp_path):
    ck = tmp_path / "erf.pt"
    torch.save(model.state_dict(), ck)
    c = dataclasses.replace(cfg, scorer_mode="erf", erf_weights=str(ck), model_path=tiny_dir, device="cpu", max_len=64,
                            K=WIN)
    sc = build_scorer(c, bm25=None)
    from erf_server.segment import segment_text
    from erf_server.store import Store

    st = Store(cfg)
    doc_id = next(d for d in st.docs if len(segment_text(st.docs[d]["ajjbqk"], c.split_mode, 128)) > 2 * WIN + 3)
    text, q = st.docs[doc_id]["ajjbqk"], sc.prepare_query("被告人酒后驾驶机动车" * 40)
    n_total = len(segment_text(text, c.split_mode, 128))
    base, full = sc.score_doc(q, doc_id, text, 1.0, True), sc.score_doc(q, doc_id, text, 1.0, True, full=True)
    assert len(base.instances) == WIN and base.selection == "prefix"
    assert len(full.instances) == full.n_instances_total == n_total > WIN and full.selection == "full"
    assert (full.score, full.E_pos, full.E_neg) == (base.score, base.E_pos, base.E_neg)
    assert [i.index for i in full.instances] == list(range(n_total)) == [i.pos for i in full.instances]
    for a, b in zip(base.instances, full.instances[:WIN]):
        assert (a.e_pos, a.e_neg, a.a_k) == (b.e_pos, b.e_neg, b.a_k)
    assert all(text[i.start:i.end] == i.text and i.e_neg is not None and i.e_pos > 0 for i in full.instances)
    assert all(len(i.top_tokens) <= 20 for i in full.instances)


def test_modes_fail_loudly_or_fall_back(cfg):
    miss = dataclasses.replace(cfg, scorer_mode="erf", erf_weights="/nonexistent.pt", model_path="/nonexistent")
    with pytest.raises(FileNotFoundError):
        build_scorer(miss, bm25=None)
    auto = dataclasses.replace(cfg, scorer_mode="auto", erf_weights="", model_path="")
    assert isinstance(build_scorer(auto, bm25=None), LexicalScorer)


def test_trimming_padding_does_not_change_results(cfg, model, tiny_dir, tmp_path, monkeypatch):
    ck = tmp_path / "erf.pt"
    torch.save(model.state_dict(), ck)
    c = dataclasses.replace(cfg, scorer_mode="erf", erf_weights=str(ck), model_path=tiny_dir, device="cpu", max_len=64,
                            K=WIN)
    sc = build_scorer(c, bm25=None)
    from erf_server.store import Store

    st = Store(cfg)
    ids = list(st.docs)[:3]
    items = [(d, st.docs[d]["ajjbqk"]) for d in ids]
    q = sc.prepare_query("被告人酒后驾驶机动车" * 3)
    trimmed = sc.score_docs(q, items, 1.0, True, full=True)
    monkeypatch.setattr(ErfScorer, "_trim", staticmethod(lambda *a: a))
    padded = sc.score_docs(q, items, 1.0, True, full=True)
    for a, b in zip(trimmed, padded):
        assert abs(a.score - b.score) < 1e-5 and len(a.instances) == len(b.instances)
        for x, y in zip(a.instances, b.instances):
            assert abs(x.e_pos - y.e_pos) < 1e-5 and abs(x.e_neg - y.e_neg) < 1e-5 and abs(x.a_k - y.a_k) < 1e-5


def test_config_only_dir_builds_the_same_structure(model, tiny_dir, tmp_path):
    import os, shutil

    bare = tmp_path / "bare"
    bare.mkdir()
    for name in ("config.json", "vocab.txt"):
        shutil.copy(os.path.join(tiny_dir, name), bare / name)
    ck = tmp_path / "erf.pt"
    torch.save(model.state_dict(), ck)
    fresh = ERFModel(str(bare))
    load_weights_strict(fresh, str(ck))
    ids, mask, types = batch(5)
    np.testing.assert_allclose(fresh.eval().forward_bags(ids, mask, types)["score"],
                               model.forward_bags(ids, mask, types)["score"], atol=1e-6)


def test_warmup_runs_and_leaves_results_unchanged(cfg, model, tiny_dir, tmp_path):
    ck = tmp_path / "erf.pt"
    torch.save(model.state_dict(), ck)
    c = dataclasses.replace(cfg, scorer_mode="erf", erf_weights=str(ck), model_path=tiny_dir, device="cpu", max_len=64,
                            K=WIN)
    sc = build_scorer(c, bm25=None)
    q = sc.prepare_query("被告人酒后驾驶机动车")
    before = sc.score_doc(q, "d", "被告人酒后驾驶机动车，血液中酒精含量超标。民警当场查获。", 1.0)
    sc.warmup()
    after = sc.score_doc(q, "d", "被告人酒后驾驶机动车，血液中酒精含量超标。民警当场查获。", 1.0)
    assert before.score == after.score and sc.health()["ckpt_hash"] == sc.ckpt_hash


def test_precomputed_retriever_serves_what_the_real_scorer_cached(cfg, model, tiny_dir, tmp_path):
    from erf_server.retrieval import Retriever

    ck = tmp_path / "erf.pt"
    torch.save(model.state_dict(), ck)
    c = dataclasses.replace(cfg, scorer_mode="erf", erf_weights=str(ck), model_path=tiny_dir, device="cpu", max_len=64,
                            cache_enabled=True, cache_dir=str(tmp_path / "cache"), warmup_forward=False)
    real = Retriever(c)
    pre = Retriever(dataclasses.replace(c, live=False, scorer_mode="auto"))
    assert type(real.scorer).__name__ == "ErfScorer" and type(pre.scorer).__name__ == "PrecomputedScorer"
    assert pre.fingerprint(1.0) == real.fingerprint(1.0)
    qid = real.store.list_queries("eval", 1)[0]["query_id"]
    live = real.retrieve(None, qid)
    assert live["served_from"] == "live"
    served = pre.retrieve(None, qid)
    assert served["served_from"] == "cache_exact" and served["candidates"] == live["candidates"]
    assert pre.cache_info()["ckpt_hash"] == real.cache_info()["ckpt_hash"] and len(pre.cache_info()["ckpt_hash"]) == 40
