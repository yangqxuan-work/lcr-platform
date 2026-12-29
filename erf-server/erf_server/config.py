from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any, Dict

import yaml

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))


def _abs(path: str) -> str:
    if not path:
        return ""
    return path if os.path.isabs(path) else os.path.join(ROOT, path)


@dataclass
class Config:
    raw: Dict[str, Any]
    host: str
    port: int
    store_dir: str
    bm25_cache_dir: str
    feedback_dir: str
    eval_dir: str
    pool_k_max: int
    top_k_max: int
    free_text_max_chars: int
    split_mode: str
    K: int
    max_len_per_inst: int
    query_max_char: int
    max_len: int
    tau: float
    lam: float
    scorer_mode: str
    device: str
    erf_weights: str
    model_path: str
    strict_load: bool
    lexical_selection: str
    match_min_similarity: float
    cache_enabled: bool = True
    cache_dir: str = ""
    reuse_cached_ranking: bool = True
    warmup_forward: bool = True
    live: bool = True
    annotations_dir: str = ""
    marks_dir: str = ""


def load_config(path: str | None = None) -> Config:
    path = path or os.environ.get("ERF_CONFIG") or os.path.join(ROOT, "config.yaml")
    with open(path, encoding="utf-8") as f:
        raw = yaml.safe_load(f) or {}
    data, search, model, sc = raw.get("data", {}), raw.get("search", {}), raw.get("model", {}), raw.get("scorer", {})
    base = os.path.dirname(os.path.abspath(path))

    def rel(p: str) -> str:
        return p if (not p or os.path.isabs(p)) else os.path.join(base, p)

    live_env = os.environ.get("ERF_LIVE")
    live = bool(raw.get("retrieve", {}).get("live", True)) if live_env in (None, "") else live_env.strip().lower() not in ("0", "false", "no", "off")

    cfg = Config(
        raw=raw,
        host=str(os.environ.get("ERF_HOST", raw.get("host", "127.0.0.1"))),
        port=int(os.environ.get("ERF_PORT", raw.get("port", 30190))),
        store_dir=rel(data.get("store_dir", "runtime/store")),
        bm25_cache_dir=rel(data.get("bm25_cache_dir", "runtime/bm25")),
        feedback_dir=rel(data.get("feedback_dir", "runtime/feedback")),
        eval_dir=rel(data.get("eval_dir", "runtime/eval")),
        pool_k_max=int(search.get("pool_k_max", 100)),
        top_k_max=int(search.get("top_k_max", 50)),
        free_text_max_chars=int(search.get("free_text_max_chars", 2000)),
        split_mode=str(model.get("split_mode", "sentence")),
        K=int(model.get("max_instances", 64)),
        max_len_per_inst=int(model.get("max_len_per_inst", 128)),
        query_max_char=int(model.get("query_max_char", 256)),
        max_len=int(model.get("max_len", 512)),
        tau=float(model.get("tau", 0.1)),
        lam=float(model.get("lambda_alpha", 1.0)),
        scorer_mode=str(os.environ.get("ERF_SCORER", sc.get("mode", "auto"))),
        device=str(sc.get("device", "auto")),
        erf_weights=rel(str(os.environ.get("ERF_WEIGHTS", sc.get("erf_weights", "")) or "")),
        model_path=rel(str(os.environ.get("ERF_MODEL_PATH", sc.get("model_path", "")) or "")),
        strict_load=bool(sc.get("strict_load", True)),
        lexical_selection=str(sc.get("lexical_selection", "best")),
        match_min_similarity=float(raw.get("match", {}).get("min_similarity", 0.12)),
        cache_enabled=bool(raw.get("cache", {}).get("enabled", True)),
        cache_dir=rel(str(raw.get("cache", {}).get("dir", "runtime/cache"))),
        reuse_cached_ranking=bool(raw.get("match", {}).get("reuse_cached_ranking", True)),
        warmup_forward=bool(sc.get("warmup_forward", True)),
        live=live,
        annotations_dir=rel(data.get("annotations_dir", "runtime/annotations")),
        marks_dir=rel(str(os.environ.get("ERF_MARKS_DIR", data.get("marks_dir", "marks")) or "")),
    )
    if cfg.split_mode not in ("sentence", "comma"):
        raise ValueError(f"split_mode 只支持 sentence 和 comma，收到 {cfg.split_mode!r}")
    return cfg
