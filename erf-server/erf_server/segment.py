from __future__ import annotations

import re
from typing import Dict, List

_DELIM = re.compile(r"([，。；？！])")


def segment_comma(text: str, max_len_per_instance: int = 128, max_instances: int | None = None) -> List[Dict]:
    """与 ERFCode/core/bert_dataset1.split_text_to_instances(split_mode='comma') 同一套贪心合并，
    额外返回每个实例在原文 text 里的字符区间 [start, end)。

    max_instances=None 返回全文所有实例（词面打分器要用）；模型只读 [:K]。
    返回项：{pos, text, model_text, start, end}，其中 text == text_orig[start:end]，
    model_text 是去掉换行后送进模型的字符串（原文没有换行时二者相同）。
    """
    if not text or not isinstance(text, str):
        return []
    kept = [i for i, ch in enumerate(text) if ch != "\n"]
    t2 = "".join(text[i] for i in kept)
    segs = _DELIM.split(t2)

    spans: List[tuple] = []  # 在 t2 坐标里的 (a, b)
    cur, cur_start, cursor = "", 0, 0
    for seg in segs:
        if len(cur) + len(seg) > max_len_per_instance:
            if cur.strip():
                lead = len(cur) - len(cur.lstrip())
                spans.append((cur_start + lead, cur_start + len(cur.rstrip())))
            cur, cur_start = seg, cursor
        else:
            if not cur:
                cur_start = cursor
            cur += seg
        cursor += len(seg)
    if cur.strip():
        lead = len(cur) - len(cur.lstrip())
        spans.append((cur_start + lead, cur_start + len(cur.rstrip())))

    out: List[Dict] = []
    for a, b in spans:
        s = t2[a:b]
        if not s or s == "[PAD]":
            continue
        start, end = kept[a], kept[b - 1] + 1
        out.append({"pos": len(out), "text": text[start:end], "model_text": s, "start": start, "end": end})
    if not out and text.strip():
        lead = len(text) - len(text.lstrip())
        end = len(text.rstrip())
        out = [{"pos": 0, "text": text[lead:end], "model_text": text.strip().replace("\n", ""), "start": lead, "end": end}]
    return out[:max_instances] if max_instances else out


_SENT_SPLIT = re.compile(r"(?<=[。！？；])")


def segment_sentence(text: str, max_len_per_instance: int = 128, max_instances: int | None = None) -> List[Dict]:
    """与 ERFCode/core/bert_dataset1.split_text_to_instances(split_mode='sentence') 同一规则：
    删换行，按 。！？； 切句，一句一个实例，不合并，去首尾空白。

    text/start/end 是整句在原文里的区间；model_text 是模型实际读到的部分，最多 max_len_per_instance 字
    （训练同样截断），超长句的后半段不参与打分。
    """
    if not text or not isinstance(text, str):
        return []
    kept = [i for i, ch in enumerate(text) if ch != "\n"]
    t2 = "".join(text[i] for i in kept)

    out: List[Dict] = []
    cursor = 0
    for part in _SENT_SPLIT.split(t2):
        lead = len(part) - len(part.lstrip())
        s = part.strip()
        a, cursor = cursor + lead, cursor + len(part)
        model_text = s[:max_len_per_instance]
        if not s or model_text == "[PAD]":
            continue
        start, end = kept[a], kept[a + len(s) - 1] + 1
        out.append({"pos": len(out), "text": text[start:end], "model_text": model_text, "start": start, "end": end})
    if not out and t2.strip():
        lead = len(t2) - len(t2.lstrip())
        end = len(t2.rstrip())
        out = [{"pos": 0, "text": text[kept[lead]:kept[end - 1] + 1], "model_text": t2.strip()[:max_len_per_instance],
                "start": kept[lead], "end": kept[end - 1] + 1}]
    return out[:max_instances] if max_instances else out


def segment_text(text: str, split_mode: str, max_len_per_instance: int = 128,
                 max_instances: int | None = None) -> List[Dict]:
    if split_mode == "sentence":
        return segment_sentence(text, max_len_per_instance, max_instances)
    if split_mode == "comma":
        return segment_comma(text, max_len_per_instance, max_instances)
    raise ValueError(f"未知的 split_mode：{split_mode!r}")
