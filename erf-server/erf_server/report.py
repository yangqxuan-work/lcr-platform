from __future__ import annotations

import html
import time
from typing import Dict, List

CSS = """
body{font:15px/1.65 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:#f6f7f9;color:#1d2330}
main{max-width:980px;margin:0 auto;padding:28px 20px 60px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px}
.sub{color:#5b6475;font-size:13px}
.badge{display:inline-block;padding:2px 10px;border-radius:12px;font-size:12px;margin-left:8px;vertical-align:middle}
.b-ok{background:#e1f3e8;color:#176b3a}.b-warn{background:#fdf0d5;color:#8a5a00}
.q{background:#fff;border:1px solid #dde1e8;border-radius:8px;padding:14px 16px;margin:14px 0}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #dde1e8;font-size:13.5px}
th,td{padding:7px 9px;border-bottom:1px solid #eceff3;text-align:left;vertical-align:top}
th{background:#f0f2f6;font-weight:600}td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.up{color:#176b3a}.down{color:#a12d2d}
.card{background:#fff;border:1px solid #dde1e8;border-radius:8px;padding:14px 16px;margin:12px 0}
.sent{border-left:3px solid #3b6fd4;padding:4px 10px;margin:8px 0;background:#f5f8ff}
.sent.neg{border-left-color:#c0504d;background:#fff5f4}
.meta{color:#5b6475;font-size:12.5px}
footer{margin-top:30px;color:#7a8394;font-size:12px}
"""


def e(x) -> str:
    return html.escape("" if x is None else str(x), quote=True)


def _shift(v: int) -> str:
    if v > 0:
        return f'<span class="up">▲{v}</span>'
    if v < 0:
        return f'<span class="down">▼{-v}</span>'
    return "—"


def build_report(search: Dict, evidences: Dict[str, Dict], engine: Dict) -> str:
    bench = search["mode"] == "benchmark"
    badge = ('<span class="badge b-ok">%s</span>' if engine["weights_loaded"] else '<span class="badge b-warn">%s</span>') % e(engine["label"])
    head = "<th>排名</th><th>文书</th><th>案由</th><th class='n'>得分</th><th class='n'>BM25 名次</th>"
    head += "<th>标注</th>" if bench else ""
    head += "<th>已读</th><th>最强证据句</th>"
    rows: List[str] = []
    for r in search["results"]:
        cov = r["coverage"]
        te = r["top_evidence"]
        cells = [f"<td class='n'>{r['rank']}</td>", f"<td>{e(r['doc_id'])}</td>", f"<td>{e(r['meta']['ajName'])}</td>",
                 f"<td class='n'>{r['score']:.4f}</td>", f"<td class='n'>{r['bm25_rank']} {_shift(r['rank_shift'])}</td>"]
        if bench:
            cells.append(f"<td>{'—' if r.get('label') is None else e(r['label'])}</td>")
        cells.append(f"<td class='n'>{cov['read_chars']}/{cov['total_chars']} 字</td>")
        cells.append(f"<td>{e(te['text']) if te else '—'}</td>")
        rows.append("<tr>" + "".join(cells) + "</tr>")
    cards: List[str] = []
    for r in search["results"]:
        ev = evidences.get(r["doc_id"])
        if not ev:
            continue
        by_idx = {s["index"]: s for s in ev["sentences"]}
        parts = [f"<div class='card'><b>#{r['rank']} 文书 {e(r['doc_id'])}</b> · {e(r['meta']['ajName'])}",
                 f"<div class='meta'>裁判结果：{e(r['meta']['pjjg'])}</div>"]
        for i in ev["top_support"][:3]:
            s = by_idx[i]
            parts.append(f"<div class='sent'>{e(s['text'])}<div class='meta'>支持证据 e⁺={s['e_pos']:.4f} · 注意力 a={s['a_k']:.3f}"
                         f" · 原文第 {s['char_span'][0]}–{s['char_span'][1]} 字</div></div>")
        for i in ev["top_conflict"]:
            s = by_idx[i]
            parts.append(f"<div class='sent neg'>{e(s['text'])}<div class='meta'>冲突证据 e⁻={s['e_neg']:.4f}</div></div>")
        parts.append("</div>")
        cards.append("".join(parts))
    note = "" if engine["capabilities"].get("conflict_channel") else "<p class='meta'>当前引擎不提供反向（冲突）证据通道，报告中不展示冲突句。</p>"
    return (
        "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'><title>法律案例检索报告</title>"
        f"<style>{CSS}</style></head><body><main>"
        f"<h1>法律案例检索报告{badge}</h1>"
        f"<div class='sub'>{'基准查询 ' + e(search['query_id']) if bench else '自由文本查询'} · 候选 {search['n_pool']} 篇，"
        f"重排 {search['n_scored']} 篇 · 用时 {search['timing_ms']['total']} ms</div>"
        f"<div class='q'><b>查询案情</b><br>{e(search['query_text'])}</div>{note}"
        f"<h2>检索结果</h2><table><thead><tr>{head}</tr></thead><tbody>{''.join(rows)}</tbody></table>"
        f"<h2>逐篇证据</h2>{''.join(cards) or '<p class=meta>无</p>'}"
        f"<footer>生成于 {time.strftime('%Y-%m-%d %H:%M')} · 打分器：{e(engine['scorer'])}。"
        "「已读」是模型实际读取的字数，超出部分不参与打分。</footer></main></body></html>"
    )
