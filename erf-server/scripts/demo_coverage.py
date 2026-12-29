#!/usr/bin/env python3
"""演示覆盖检查：不联网、不跑模型，只看磁盘上的缓存、案例原文和离线标注能不能撑住演示。

用法（在 erf-server 目录下）：
  python scripts/demo_coverage.py [--config path] [--allow-manifest] [--write-manifest]

检查项：
  1. 缓存指纹：权重文件在就核对 sha1，不在只剩随缓存附带的 fingerprint.json 时算「未能核验」，默认判不通过
     （确认缓存就是用那份权重算的，再加 --allow-manifest）。
  2. 29 个可见案情：检索结果是否精确命中缓存、候选案例的案情和裁判结果能否读到、离线标注是否齐备。
  3. 平台的 10 个示例：按用户点示例后真正发出去的文本走一遍，结果是「原文命中」「样例复用」还是「缓存未覆盖」。
有任何一项不通过时退出码为 1。
"""
import argparse
import dataclasses
import gzip
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..")))

from erf_server import annotations as ann  # noqa: E402
from erf_server.config import load_config  # noqa: E402
from erf_server.precomputed import write_manifest  # noqa: E402
from erf_server.retrieval import Retriever  # noqa: E402
from erf_server.store import StoreError  # noqa: E402

LABEL = {"cache_exact": "原文命中", "cache_reused": "样例复用", "live": "实时检索"}
NETWORK = [
    ("检索与候选案例、案例原文、离线标注", "本机 erf-server + 本地文件", "否"),
    ("云模型对话（追问、对比分析）", "用户自配的模型服务", "是"),
    ("按需查法条与引用核验", "北大法宝 MCP", "仅用户问到法条时"),
    ("微信连接", "微信服务", "仅启用时"),
]


def examples(queries, limit: int = 10):
    """与 toExamples 同一规则：先挑首个罪名互不相同的，不够再按顺序补。"""
    seen, first, rest = set(), [], []
    for q in queries:
        crime = (q.get("crime") or [""])[0].strip()
        text = q["text"]
        if not crime or not 2 <= len(text.strip()) <= 6000:
            continue
        (rest if crime in seen else first).append({"title": crime, "text": text, "query_id": q["query_id"]})
        seen.add(crime)
    return (first + rest)[:limit]


def scan_fingerprints(directory: str, fp: str):
    total = match = 0
    for name in os.listdir(directory) if os.path.isdir(directory) else []:
        if not name.endswith(".json.gz"):
            continue
        total += 1
        try:
            with gzip.open(os.path.join(directory, name), "rb") as f:
                match += json.loads(f.read().decode("utf-8")).get("fp") == fp
        except (OSError, ValueError, EOFError):
            pass
    return total, match


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None)
    ap.add_argument("--allow-manifest", action="store_true", help="权重文件不在时接受 fingerprint.json")
    ap.add_argument("--write-manifest", action="store_true", help="权重文件在本机且与缓存一致时，写出 runtime/cache/fingerprint.json")
    args = ap.parse_args(argv)
    cfg = dataclasses.replace(load_config(args.config), live=False)
    rt = Retriever(cfg)
    ok = True

    h = rt.scorer.health() or {}
    fp = rt.fingerprint(cfg.lam)
    total, match = scan_fingerprints(rt.cache.dir, fp)
    source, ckpt = h.get("ckpt_source", "file" if h.get("ckpt_hash") else "none"), h.get("ckpt_hash")
    if rt.scorer.name == "lexical":
        verdict, good = "词面演示打分器（没有权重，缓存按词面指纹隔离）", True
    elif source == "file" and h.get("manifest_match") is not False and match > 0:
        verdict, good = "已核验：权重文件 sha1 与缓存一致", True
    elif source == "manifest":
        verdict, good = "未能核验：权重文件不在本机，只有随缓存附带的 fingerprint.json", args.allow_manifest
    elif source == "file" and h.get("manifest_match") is False:
        verdict, good = "不一致：权重文件的 sha1 与 fingerprint.json 不同，缓存不是用这份权重算的", False
    else:
        verdict, good = "缓存里没有与当前权重和参数对应的条目", False
    ok &= good
    if args.write_manifest and good and source == "file" and match > 0:
        print(f"    已写指纹清单 {write_manifest(rt.cache.dir, ckpt, {'K': cfg.K, 'split_mode': cfg.split_mode, 'lam': cfg.lam})}")
    print(f"[1] 缓存指纹：{verdict}\n    权重 sha1 {str(ckpt)[:12] or '无'}（来源 {source}），K={cfg.K}，{cfg.split_mode}，λ={cfg.lam}；"
          f"缓存文件 {total} 个，与当前指纹一致 {match} 个")

    queries = rt.store.list_queries("all", 200)
    print(f"\n[2] 可见案情 {len(queries)} 个")
    print(f"    {'案情':<8}{'检索缓存':<10}{'证据缓存':<10}{'案情可读':<10}{'裁判结果可读':<12}{'标注有效':<10}")
    miss_q = 0
    for q in queries:
        qid, text = q["query_id"], q["text"]
        cands = rt.store.candidates(qid)
        r_hit = rt.cache.get("retrieve", fp, text) is not None
        e_hit = sum(rt.cache.get("evidence", fp, d, text) is not None for d in cands)
        facts = sum(bool(rt.store.docs[d]["ajjbqk"]) for d in cands)
        verdicts = sum(bool(rt.store.docs[d]["pjjg"]) for d in cands)
        good_ann = sum(ann.read(cfg.annotations_dir, d, rt.store.docs[d])[0] == "ok" for d in cands)
        n = len(cands)
        miss_q += (not r_hit) or e_hit < n
        print(f"    {qid:<8}{'是' if r_hit else '否':<10}{f'{e_hit}/{n}':<10}{f'{facts}/{n}':<10}{f'{verdicts}/{n}':<12}{f'{good_ann}/{n}':<10}")
    ok &= miss_q == 0

    print("\n[3] 平台示例（用户点示例后实际发出的文本）")
    for i, ex in enumerate(examples(queries), start=1):
        try:
            res = rt.retrieve(ex["text"], None)
            first = res["candidates"][0]["doc_id"] if res["candidates"] else None
            ev = rt.evidence(first, None, ex["text"], cfg.lam)["served_from"] if first else "-"
            note = f"检索「{LABEL[res['served_from']]}」，首个案例证据「{LABEL.get(ev, ev)}」，相近案情 {res['matched']['query_id']}"
        except StoreError as exc:
            ok, note = False, f"缓存未覆盖（{exc.code}）"
        print(f"    {i:>2}. {ex['title']:<14} {note}")

    print("\n[4] 演示时仍会出网的部分")
    for what, where, net in NETWORK:
        print(f"    {what}：{where}；出网：{net}")
    print(f"\n结论：{'演示链路可以只靠本地缓存跑通' if ok else '有未通过项，见上方'}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
