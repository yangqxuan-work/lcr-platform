from __future__ import annotations

import gzip
import hashlib
import json
import os
import tempfile
import threading
from collections import OrderedDict
from typing import Any, Dict, List, Optional

# 检索结果缓存：每条一个 gzip-JSON 文件，前面放一个小的内存 LRU。
# 键里带「引擎指纹」（打分器、权重哈希、切分与长度参数、λ），换权重或参数后旧条目自然读不到。

LRU_SIZE = 256


def engine_fingerprint(*parts: Any) -> str:
    return "|".join(str(p) for p in parts)


class ResultCache:
    def __init__(self, directory: str, enabled: bool = True, lru_size: int = LRU_SIZE):
        self.dir = directory
        self.enabled = bool(enabled and directory)
        self.lru_size = lru_size
        self._lru: "OrderedDict[str, str]" = OrderedDict()
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0
        if self.enabled:
            os.makedirs(self.dir, exist_ok=True)

    @staticmethod
    def _digest(kind: str, fp: str, parts: List[str]) -> str:
        raw = json.dumps([kind, fp, parts], ensure_ascii=False, separators=(",", ":"))
        return hashlib.sha1(raw.encode("utf-8")).hexdigest()

    def _path(self, kind: str, digest: str) -> str:
        return os.path.join(self.dir, f"{kind}-{digest}.json.gz")

    def get(self, kind: str, fp: str, *parts: str) -> Optional[Dict]:
        if not self.enabled:
            return None
        plist = [str(p) for p in parts]
        digest = self._digest(kind, fp, plist)
        with self._lock:
            text = self._lru.get(digest)
            if text is not None:
                self._lru.move_to_end(digest)
        if text is None:
            text = self._read(kind, digest, fp, plist)
            if text is not None:
                self._remember(digest, text)
        with self._lock:
            if text is None:
                self.misses += 1
                return None
            self.hits += 1
        return json.loads(text)

    def put(self, kind: str, fp: str, *parts_and_payload: Any) -> None:
        if not self.enabled:
            return
        *parts, payload = parts_and_payload
        plist = [str(p) for p in parts]
        digest = self._digest(kind, fp, plist)
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        envelope = json.dumps({"fp": fp, "kind": kind, "parts": plist, "payload": json.loads(text)},
                              ensure_ascii=False, separators=(",", ":"))
        fd, tmp = tempfile.mkstemp(dir=self.dir, prefix=".tmp-", suffix=".gz")
        try:
            with os.fdopen(fd, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as gz:
                gz.write(envelope.encode("utf-8"))
            os.replace(tmp, self._path(kind, digest))
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        self._remember(digest, text)

    def _remember(self, digest: str, text: str) -> None:
        with self._lock:
            self._lru[digest] = text
            self._lru.move_to_end(digest)
            while len(self._lru) > self.lru_size:
                self._lru.popitem(last=False)

    def _read(self, kind: str, digest: str, fp: str, plist: List[str]) -> Optional[str]:
        path = self._path(kind, digest)
        try:
            with gzip.open(path, "rb") as f:
                env = json.loads(f.read().decode("utf-8"))
            if env.get("fp") != fp or env.get("kind") != kind or env.get("parts") != plist:
                return None
            return json.dumps(env["payload"], ensure_ascii=False, separators=(",", ":"))
        except (OSError, EOFError, ValueError, KeyError, UnicodeDecodeError):
            return None

    def entries(self) -> int:
        if not self.enabled:
            return 0
        try:
            return sum(1 for n in os.listdir(self.dir) if n.endswith(".json.gz"))
        except OSError:
            return 0

    def disk_bytes(self) -> int:
        if not self.enabled:
            return 0
        total = 0
        for n in os.listdir(self.dir):
            try:
                total += os.path.getsize(os.path.join(self.dir, n))
            except OSError:
                pass
        return total
