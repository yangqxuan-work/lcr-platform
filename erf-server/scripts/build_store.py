#!/usr/bin/env python3
"""Extract LeCaRD into compact files under runtime/store/ (stdlib only).

Output:
  queries.json     [{query_id, split, text, crime, n_candidates}]
  candidates.json  {query_id: [doc_id, ...]}        candidate pool of that query
  labels.json      {query_id: {doc_id: grade 0-3}}   LeCaRD label_top30_dict
  docs.json        {doc_id: {ajName, ajjbqk, pjjg, n_chars}}
  full_texts.json  {doc_id: qw}
  reasoning.json   {doc_id: cpfxgc}  (本院认为，按需加载)
  meta.json        counts and source hashes
Split comes from ERFCode/configs/elcr_eval_split.json: final -> test (20),
tune -> eval (9), everything else -> train.
"""
import argparse
import hashlib
import json
import os
import sys
import zipfile
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))
LUC = os.path.abspath(os.path.join(ROOT, "..", "..", ".."))
DEFAULT_DATA = os.path.join(LUC, "不确定性已知的法律案件检索", "LeCaRD-main", "data")
DEFAULT_SPLIT = os.path.join(LUC, "ERFCode", "configs", "elcr_eval_split.json")


def sha1_file(path):
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=DEFAULT_DATA)
    ap.add_argument("--split", default=DEFAULT_SPLIT)
    ap.add_argument("--out", default=os.path.join(ROOT, "runtime", "store"))
    args = ap.parse_args()

    qpath = os.path.join(args.data, "query", "query.json")
    with open(qpath, encoding="utf-8") as f:
        raw_queries = [json.loads(line) for line in f if line.strip()]
    with open(os.path.join(args.data, "label", "label_top30_dict.json"), encoding="utf-8") as f:
        labels = json.load(f)
    with open(args.split, encoding="utf-8") as f:
        split_cfg = json.load(f)
    test_ids, eval_ids = set(split_cfg["final"]), set(split_cfg["tune"])

    docs, pools = {}, defaultdict(list)
    n_files, n_conflict = 0, 0
    for zname in ("candidates1.zip", "candidates2.zip"):
        with zipfile.ZipFile(os.path.join(args.data, "candidates", zname)) as z:
            for name in z.namelist():
                if not name.endswith(".json"):
                    continue
                parts = name.split("/")
                qid, doc_id = parts[-2], parts[-1][:-5]
                d = json.loads(z.read(name).decode("utf-8"))
                n_files += 1
                pools[qid].append(doc_id)
                rec = {
                    "ajName": (d.get("ajName") or "").strip(),
                    "ajjbqk": d.get("ajjbqk") or "",
                    "pjjg": (d.get("pjjg") or "").strip(),
                    "cpfxgc": (d.get("cpfxgc") or "").strip(),
                    "qw": d.get("qw") or "",
                }
                rec["n_chars"] = len(rec["ajjbqk"])
                if doc_id in docs:
                    n_conflict += int(docs[doc_id]["ajjbqk"] != rec["ajjbqk"])
                else:
                    docs[doc_id] = rec

    queries = []
    for q in raw_queries:
        qid = str(q["ridx"])
        split = "test" if qid in test_ids else "eval" if qid in eval_ids else "train"
        queries.append({
            "query_id": qid, "split": split, "text": q["q"].strip(),
            "crime": q.get("crime", []), "n_candidates": len(pools.get(qid, [])),
        })

    os.makedirs(args.out, exist_ok=True)
    dump = lambda name, obj: json.dump(obj, open(os.path.join(args.out, name), "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    dump("queries.json", queries)
    dump("candidates.json", dict(pools))
    dump("labels.json", {str(k): {str(d): int(g) for d, g in v.items()} for k, v in labels.items()})
    full_texts = {k: v.get("qw", "") for k, v in docs.items()}
    reasoning = {k: v.get("cpfxgc", "") for k, v in docs.items()}
    for v in docs.values(): v.pop("cpfxgc", None); v.pop("qw", None)
    dump("reasoning.json", reasoning)
    dump("docs.json", docs)
    dump("full_texts.json", full_texts)

    lens = [d["n_chars"] for d in docs.values()]
    by_file = sorted(len(v) for v in pools.values())
    meta = {
        "n_queries": len(queries),
        "split_counts": {s: sum(q["split"] == s for q in queries) for s in ("test", "eval", "train")},
        "n_candidate_files": n_files,
        "n_unique_docs": len(docs),
        "n_duplicate_id_content_conflicts": n_conflict,
        "queries_with_candidate_pool": len(pools),
        "pool_size_min_max": [by_file[0], by_file[-1]] if by_file else None,
        "ajjbqk_mean_chars_unique": round(sum(lens) / max(1, len(lens)), 1),
        "sources": {"query.json": sha1_file(qpath), "split.json": sha1_file(args.split)},
    }
    dump("meta.json", meta)
    print(json.dumps(meta, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    sys.exit(main())
