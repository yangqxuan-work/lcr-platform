from __future__ import annotations

import hashlib
import json
import os
import time
from typing import Dict, List, Optional, Tuple

from .config import Config
from .evidence import DocScore
from .scorers import Scorer
from .store import StoreError

# 预计算模式（retrieve.live=false）：不加载权重、不跑模型，结果只来自 runtime/cache。
# 缓存键里带权重文件的 sha1，所以这里要拿到同一个哈希：权重文件在就现算（按大小和修改时间缓存），
# 不在就用随缓存一起拷过来的 fingerprint.json。

MANIFEST_NAME = "fingerprint.json"
SHA_CACHE_NAME = "weights-sha1.json"
MISS_MESSAGE = "这段案情暂无预计算结果"


def precomputed_miss() -> StoreError:
    return StoreError(409, "precomputed_miss", MISS_MESSAGE)


def file_sha1(path: str) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 22), b""):
            h.update(chunk)
    return h.hexdigest()


def weights_sha1(path: str, cache_dir: str = "") -> str:
    """权重文件的 sha1；同一路径、大小、修改时间不变就直接用上次的结果。"""
    st = os.stat(path)
    key = {"path": os.path.abspath(path), "size": st.st_size, "mtime_ns": st.st_mtime_ns}
    memo = os.path.join(cache_dir, SHA_CACHE_NAME) if cache_dir else ""
    if memo and os.path.exists(memo):
        try:
            with open(memo, encoding="utf-8") as f:
                old = json.load(f)
            if all(old.get(k) == v for k, v in key.items()) and isinstance(old.get("sha1"), str):
                return old["sha1"]
        except (OSError, ValueError):
            pass
    digest = file_sha1(path)
    if memo:
        try:
            os.makedirs(cache_dir, exist_ok=True)
            tmp = memo + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({**key, "sha1": digest}, f)
            os.replace(tmp, memo)
        except OSError:
            pass
    return digest


def read_manifest(cache_dir: str) -> Optional[Dict]:
    path = os.path.join(cache_dir, MANIFEST_NAME) if cache_dir else ""
    if not path or not os.path.exists(path):
        return None
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) and isinstance(data.get("ckpt_hash"), str) else None
    except (OSError, ValueError):
        return None


def write_manifest(cache_dir: str, ckpt_hash: str, extra: Optional[Dict] = None) -> str:
    os.makedirs(cache_dir, exist_ok=True)
    path = os.path.join(cache_dir, MANIFEST_NAME)
    body = {"ckpt_hash": ckpt_hash, "scorer": "erf", "created": time.strftime("%Y-%m-%dT%H:%M:%S"), **(extra or {})}
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(body, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)
    return path


def resolve_ckpt(cfg: Config) -> Tuple[str, str, Optional[bool]]:
    """返回 (权重哈希, 来源 file|manifest|none, 与随缓存附带的 fingerprint.json 是否一致；没有清单时为 None)。"""
    manifest = read_manifest(cfg.cache_dir)
    if cfg.erf_weights and os.path.isfile(cfg.erf_weights):
        digest = weights_sha1(cfg.erf_weights, cfg.cache_dir if cfg.cache_enabled else "")
        return digest, "file", (None if manifest is None else manifest["ckpt_hash"] == digest)
    if manifest is not None and manifest["ckpt_hash"]:
        return manifest["ckpt_hash"], "manifest", True
    return "", "none", None


class PrecomputedScorer(Scorer):
    """占位打分器：和 ERF 打分器同名同能力，缓存键完全一致，但任何实时打分都直接回 409。"""

    name = "erf"
    weights_loaded = False
    label = "ERF 句子级证据模型（预计算结果）"
    evidence_scale = "raw_exp_tanh"
    capabilities = {"conflict_channel": True, "opinion": True, "token_attention": True, "highlights": False}

    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.ckpt_hash, self.ckpt_source, self.manifest_match = resolve_ckpt(cfg)

    def prepare_query(self, text: str):
        raise precomputed_miss()

    def score_doc(self, qctx, doc_id: str, text: str, lam: float, with_tokens: bool = False,
                  full: bool = False) -> DocScore:
        raise precomputed_miss()

    def score_docs(self, qctx, items: List[tuple], lam: float, with_tokens: bool = False,
                   full: bool = False) -> List[DocScore]:
        raise precomputed_miss()

    def health(self) -> Dict:
        return {"device": "none", "ckpt_hash": self.ckpt_hash or None, "ckpt_source": self.ckpt_source,
                "manifest_match": self.manifest_match}
