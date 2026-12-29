#!/usr/bin/env python3
"""给演示覆盖的候选案例做规则式离线标注，写到 runtime/annotations/<doc_id>.json。

用法（在 erf-server 目录下）：
  python scripts/annotate.py                # 29 个可见案情的全部候选（约 800 篇）
  python scripts/annotate.py --scope all    # 整个案例库
  python scripts/annotate.py --force        # 已有且校验通过的文件也重写（默认跳过）

纯规则，不联网、不用模型；标注都是原文区间（text == 原文[start:end]），没找到的写进 missing（未见记载）。
生成的文件 reviewed=false，等人工审核后再改。
"""
import argparse
import collections
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..")))

from erf_server import annotations as ann  # noqa: E402
from erf_server.config import load_config  # noqa: E402
from erf_server.store import Store  # noqa: E402


def demo_doc_ids(store: Store):
    seen = {}
    for q in store.list_queries("all", 200):
        for d in store.candidates(q["query_id"]):
            seen.setdefault(d, None)
    return list(seen)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--scope", choices=("demo", "all"), default="demo")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--config", default=None)
    args = ap.parse_args(argv)
    cfg = load_config(args.config)
    store = Store(cfg)
    ids = demo_doc_ids(store) if args.scope == "demo" else list(store.docs)
    written = skipped = 0
    tag_docs = collections.Counter()
    missing = collections.Counter()
    profiles = collections.Counter()
    n_items = 0
    for doc_id in ids:
        doc = store.docs[doc_id]
        status, cur = ann.read(cfg.annotations_dir, doc_id, doc)
        if status == "ok" and not args.force:
            result, skipped = cur, skipped + 1
        else:
            result = ann.annotate(doc_id, doc)
            assert ann.validate(doc, result) == "ok", doc_id
            ann.write(cfg.annotations_dir, result)
            written += 1
        profiles[result["profile"]] += 1
        n_items += len(result["items"])
        for t in {i["tag"] for i in result["items"]}:
            tag_docs[t] += 1
        for t in result["missing"]:
            missing[t] += 1
    n = len(ids)
    print(f"范围 {args.scope}：{n} 篇；新写 {written}，跳过 {skipped}；目录 {cfg.annotations_dir}")
    print(f"类型：伤害类 {profiles['injury']}，其他 {profiles['general']}；平均每篇 {n_items / max(n, 1):.1f} 条标注")
    print("各标签出现的文书数 / 记为未见记载的文书数：")
    for t in ann.TAGS:
        print(f"  {t}：{tag_docs[t]} / {missing[t]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
