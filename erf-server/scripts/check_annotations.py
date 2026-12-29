#!/usr/bin/env python3
"""用当前案例库重新校验 runtime/annotations 里的每个文件。

用法：python scripts/check_annotations.py [--config path]
  stale   原文的哈希变了，标注可能已经对不上
  invalid 结构不对，或区间取出来的文字和 text 不一致
有 stale 或 invalid 时退出码为 1。
"""
import argparse
import collections
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..")))

from erf_server import annotations as ann  # noqa: E402
from erf_server.config import load_config  # noqa: E402
from erf_server.store import Store  # noqa: E402


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None)
    args = ap.parse_args(argv)
    cfg = load_config(args.config)
    store = Store(cfg)
    counts = collections.Counter()
    bad = []
    names = sorted(n for n in os.listdir(cfg.annotations_dir) if n.endswith(".json")) if os.path.isdir(cfg.annotations_dir) else []
    for name in names:
        doc_id = name[:-5]
        doc = store.docs.get(doc_id)
        if doc is None:
            counts["orphan"] += 1
            bad.append((doc_id, "orphan"))
            continue
        try:
            with open(os.path.join(cfg.annotations_dir, name), encoding="utf-8") as f:
                data = json.load(f)
            status = ann.validate(doc, data) if isinstance(data, dict) else "invalid"
        except (OSError, ValueError):
            status = "invalid"
        counts[status] += 1
        if status != "ok":
            bad.append((doc_id, status))
    print(f"标注文件 {len(names)} 个：ok {counts['ok']}，stale {counts['stale']}，invalid {counts['invalid']}，无对应文书 {counts['orphan']}")
    for doc_id, status in bad[:20]:
        print(f"  {doc_id}: {status}")
    return 1 if bad else 0


if __name__ == "__main__":
    raise SystemExit(main())
