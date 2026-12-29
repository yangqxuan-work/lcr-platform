#!/usr/bin/env python3
"""预先算好评测案情的检索结果和逐句证据，写进 runtime/cache。

用法（在 erf-server 目录下）：
  python scripts/warmup.py                          # 29 个可见案情，每个案情的全部候选都算证据
  python scripts/warmup.py --queries 10             # 只算前 10 个案情
  python scripts/warmup.py --evidence top:10        # 每个案情只算排名前 10 的候选
  python scripts/warmup.py --config /path/to/config.yaml

可以中断后重跑：已经在缓存里的条目会直接跳过。
推荐在有 GPU 的机器上跑一遍，再把整个 runtime/cache 目录拷到演示机器上。
"""
import argparse
import dataclasses
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))
sys.path.insert(0, ROOT)

from erf_server.config import load_config  # noqa: E402
from erf_server.precomputed import write_manifest  # noqa: E402
from erf_server.retrieval import Retriever  # noqa: E402


def parse_evidence(value: str):
    if value == "all":
        return None
    if value.startswith("top:") and value[4:].isdigit() and int(value[4:]) > 0:
        return int(value[4:])
    raise argparse.ArgumentTypeError("--evidence 只能是 all 或 top:K（K 为正整数）")


def parse_queries(value: str):
    if value == "all":
        return None
    if value.isdigit() and int(value) > 0:
        return int(value)
    raise argparse.ArgumentTypeError("--queries 只能是 all 或正整数")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--queries", type=parse_queries, default=None, help="all 或前 N 个可见案情，默认 all")
    ap.add_argument("--evidence", type=parse_evidence, default=None, help="all 或 top:K，默认 all")
    ap.add_argument("--config", default=None, help="config.yaml 路径")
    args = ap.parse_args(argv)

    cfg = load_config(args.config)
    cfg = dataclasses.replace(cfg, live=True)  # 预热就是要实时打分；演示机上的 live=false 只管服务
    if not cfg.cache_enabled:
        print("config.yaml 里 cache.enabled 为 false，没有地方可写。", file=sys.stderr)
        return 2
    t_load = time.perf_counter()
    rt = Retriever(cfg)
    print(f"打分器：{rt.scorer.engine()['scorer']}（权重已加载：{rt.scorer.weights_loaded}），"
          f"加载 {time.perf_counter() - t_load:.1f}s，缓存目录 {rt.cache.dir}")

    queries = rt.store.list_queries("all", 200)  # 与 GET /api/v1/queries?split=all 同一顺序（eval + test）
    if args.queries is not None:
        queries = queries[: args.queries]

    computed = skipped = docs_scored = 0
    spent = 0.0
    t_all = time.perf_counter()
    for qi, q in enumerate(queries, start=1):
        qid = q["query_id"]
        t0 = time.perf_counter()
        res = rt.retrieve(None, qid)
        cached = bool(res["timing_ms"].get("cached"))
        n_docs = len(res["candidates"])
        if cached:
            skipped += 1
        else:
            spent += time.perf_counter() - t0
            computed += 1
            docs_scored += n_docs
        cands = res["candidates"] if args.evidence is None else res["candidates"][: args.evidence]
        ev_new = 0
        for c in cands:
            t1 = time.perf_counter()
            ev = rt.evidence(c["doc_id"], qid, None, cfg.lam)
            if not ev["timing_ms"].get("cached"):
                ev_new += 1
                spent += time.perf_counter() - t1
        computed += ev_new
        docs_scored += ev_new
        skipped += len(cands) - ev_new
        print(f"[{qi}/{len(queries)}] {qid} 检索{'命中缓存' if cached else '已计算'}，"
              f"证据 {len(cands)} 篇（新算 {ev_new}），累计 {time.perf_counter() - t_all:.0f}s", flush=True)

    per_doc = spent / docs_scored if docs_scored else 0.0
    print("\n汇总")
    print(f"  案情 {len(queries)} 个；新算 {computed} 个条目，跳过已缓存 {skipped} 个")
    print(f"  新算耗时 {spent:.1f}s，平均每篇文书 {per_doc:.2f}s")
    print(f"  缓存条目 {rt.cache.entries()} 个，占用 {rt.cache.disk_bytes() / 1e6:.1f} MB")
    ckpt = (rt.scorer.health() or {}).get("ckpt_hash")
    if rt.scorer.name == "erf" and ckpt:
        # 随缓存一起拷走：演示机没有权重文件时，用它核对缓存对应的是哪一份权重
        path = write_manifest(cfg.cache_dir, ckpt, {"K": cfg.K, "split_mode": cfg.split_mode, "lam": cfg.lam})
        print(f"  已写指纹清单 {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
