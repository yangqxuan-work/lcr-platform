from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
import time
from typing import Dict, List, Optional, Tuple

from .segment import segment_sentence

# 离线标注：规则式初标，不联网、不用模型。每条标注都是原文里的一个区间，text 必须等于 source[start:end]。
# 没找到就写进 missing（语义是「未见记载」），不猜；reviewed=false 表示还没有人工审核。

VERSION = 1
GENERATOR = "rule-v1"
TAGS = ["案发起因", "参与人及行为", "伤害行为", "损伤结果", "事后行为", "影响比较的关键事实", "裁判结果"]
GENERAL_TAGS = ["参与人及行为", "事后行为", "影响比较的关键事实", "裁判结果"]  # 非伤害类案件只要求这几项
FIELDS = ("ajjbqk", "pjjg")
MAX_SPAN = 260
LIMITS = {"案发起因": 2, "参与人及行为": 3, "伤害行为": 3, "损伤结果": 3, "事后行为": 4, "影响比较的关键事实": 6, "裁判结果": 8}

_PROCEDURE = re.compile(r"指控|认为|辩护|辩称|提出|意见|建议|出示|质证|庭审|开庭|宣读|抗诉|上诉")
_INJURY = re.compile(r"伤害|殴打|持刀|刺伤|砍|捅|打伤|轻伤|重伤|死亡|揪打|扭打")
_CAUSE = re.compile(r"因[^，。；]{0,24}(琐事|纠纷|矛盾|口角|争吵|争执|债务|欠款|感情|生意|费用|赔偿|拆迁|工资)"
                    r"|发生了?(口角|争吵|争执|冲突|纠纷|矛盾|摩擦)|(产生|引发|引起|激化)[^，。；]{0,6}(矛盾|纠纷|冲突)|喝酒|聚餐|吃饭期间")
_ACTOR = re.compile(r"(被告人|上诉人|原审被告人)[^，。；]{1,8}")
_ACT = re.compile(r"驾驶|驾车|殴打|持刀|刺|砍|打|踢|推|窃取|盗窃|偷|抢|骗|贩卖|运输|制造|开设|赌|隐瞒|掩饰|阻碍|拒不|纠集|聚集|扭打|揪打|扔|掏出|拔出")
_HURT = re.compile(r"持刀|持[^，。；]{0,8}(刀|棍|棒|砖|瓶)|刺伤|捅|砍|割|殴打|拳打|脚踢|打伤|扭打|揪打|推搡|击打|掐|扇|抡|拿起[^，。；]{0,10}(刀|棍|棒|瓶|凳)")
_RESULT = re.compile(r"轻伤|重伤|轻微伤|损伤|伤情|骨折|死亡|经抢救|抢救无效|伤残|鉴定(意见|为)|法医|受伤|出血|缝合|住院|伤害程度")
_AFTER = re.compile(r"自首|投案|主动(到案|报警)|如实供述|坦白|退赔|退赃|赔偿|谅解|认罪认罚|自愿认罪|悔罪|当庭认罪|抓获|报警|救治|送医|缴纳|预缴")
_FACTS = [
    re.compile(r"(乙醇|酒精)[^，。；]{0,16}\d"),
    re.compile(r"(价值|数额|共计|合计|总计|损失|赃款)[^，。；]{0,12}\d[\d,.]*\s*余?元"),
    re.compile(r"持刀|凶器|管制刀具|弹簧刀|折叠刀|匕首|砍刀|水果刀|木棍|铁棍"),
    re.compile(r"累犯|前科|劣迹|曾因[^，。；]{0,20}(被|受)|刑满释放|行政处罚"),
    re.compile(r"从轻|从重|减轻处罚|酌定|免予|缓刑|从宽"),
    re.compile(r"未成年|限制(刑事)?责任能力|精神"),
]
_VERDICT = re.compile(r"判处|免予刑事处罚|宣告缓刑|定罪免刑|无罪|撤销|维持|驳回|改判|发回")
_APPEAL = re.compile(r"如不服|提出上诉|书面上诉|应交上诉状")
_SUBJECT = re.compile(r"(?:被告人|上诉人|原审被告人)([^\s，。；、：（）\d]{1,10}?)(?=犯|因|以|在|，|、)")


def source_sha1(doc: Dict) -> str:
    raw = (doc.get("ajjbqk") or "") + "\u0000" + (doc.get("pjjg") or "")
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def _fit(text: str, start: int, end: int, at: int) -> Tuple[int, int]:
    """句子太长时只留命中位置附近的几个小句；起止都落在原文的小句边界上。"""
    if end - start > MAX_SPAN:
        lo = max(start, at - 90)
        cut = text.rfind("，", start, lo + 1)
        lo = cut + 1 if cut >= start else lo
        hi = min(end, lo + MAX_SPAN)
        cut = text.rfind("，", lo, hi)
        hi = cut + 1 if cut > lo and hi < end else hi
        start, end = lo, hi
    while start < end and text[start].isspace():
        start += 1
    while end > start and text[end - 1].isspace():
        end -= 1
    return start, end


def _sentences(text: str) -> List[Tuple[int, int]]:
    return [(s["start"], s["end"]) for s in segment_sentence(text, 10 ** 9)]


def _add(items: List[Dict], tag: str, field: str, text: str, span: Tuple[int, int], at: int, **extra) -> bool:
    start, end = _fit(text, span[0], span[1], at)
    if end <= start or sum(1 for i in items if i["tag"] == tag) >= LIMITS[tag]:
        return False
    if any(i["tag"] == tag and i["field"] == field and i["start"] < end and start < i["end"] for i in items):
        return False
    items.append({"tag": tag, "field": field, "start": start, "end": end, "text": text[start:end], **extra})
    return True


def annotate(doc_id: str, doc: Dict) -> Dict:
    facts, verdict = doc.get("ajjbqk") or "", doc.get("pjjg") or ""
    items: List[Dict] = []
    spans = _sentences(facts)
    profile = "injury" if _INJURY.search(facts) else "general"
    for sp in spans:
        sent = facts[sp[0]:sp[1]]
        plain = not _PROCEDURE.search(sent)
        m = _CAUSE.search(sent)
        if m:
            _add(items, "案发起因", "ajjbqk", facts, sp, sp[0] + m.start())
        if plain and _ACTOR.search(sent) and (m := _ACT.search(sent)):
            _add(items, "参与人及行为", "ajjbqk", facts, sp, sp[0] + m.start())
        if plain and (m := _HURT.search(sent)):
            _add(items, "伤害行为", "ajjbqk", facts, sp, sp[0] + m.start())
        if (m := _RESULT.search(sent)):
            _add(items, "损伤结果", "ajjbqk", facts, sp, sp[0] + m.start())
        if (m := _AFTER.search(sent)):
            _add(items, "事后行为", "ajjbqk", facts, sp, sp[0] + m.start())
    for pattern in _FACTS:  # 每类关键事实只取第一处
        for sp in spans:
            m = pattern.search(facts[sp[0]:sp[1]])
            if m and _add(items, "影响比较的关键事实", "ajjbqk", facts, sp, sp[0] + m.start()):
                break
    for sp in _sentences(verdict):
        sent = verdict[sp[0]:sp[1]]
        if _VERDICT.search(sent) and not (_APPEAL.search(sent) and "判处" not in sent):
            who = _SUBJECT.search(sent)
            _add(items, "裁判结果", "pjjg", verdict, sp, sp[0], **({"subject": who.group(1)} if who else {}))
    items.sort(key=lambda i: (TAGS.index(i["tag"]), FIELDS.index(i["field"]), i["start"]))
    required = TAGS if profile == "injury" else GENERAL_TAGS
    present = {i["tag"] for i in items}
    return {"doc_id": str(doc_id), "version": VERSION, "generator": GENERATOR, "reviewed": False,
            "source_sha1": source_sha1(doc), "profile": profile, "annotated_at": time.strftime("%Y-%m-%d"),
            "items": items, "missing": [t for t in required if t not in present]}


def validate(doc: Dict, ann: Dict) -> str:
    """ok：锚点都对得上；stale：原文变了（哈希不同）；invalid：结构不对或区间对不上原文。"""
    try:
        if ann.get("version") != VERSION or not isinstance(ann.get("items"), list):
            return "invalid"
        if ann.get("source_sha1") != source_sha1(doc):
            return "stale"
        for it in ann["items"]:
            src = doc.get(it["field"]) if it["field"] in FIELDS else None
            if src is None or it["tag"] not in TAGS:
                return "invalid"
            if not (0 <= it["start"] < it["end"] <= len(src)) or src[it["start"]:it["end"]] != it["text"]:
                return "invalid"
        return "ok"
    except (KeyError, TypeError):
        return "invalid"


def path_for(directory: str, doc_id: str) -> str:
    return os.path.join(directory, f"{doc_id}.json")


def write(directory: str, ann: Dict) -> None:
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".tmp-", suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(ann, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path_for(directory, ann["doc_id"]))


def read(directory: str, doc_id: str, doc: Dict) -> Tuple[str, Optional[Dict]]:
    """返回 (absent|ok|stale|invalid, 标注内容；只有 ok 才带内容)。"""
    path = path_for(directory, doc_id)
    if not directory or not os.path.exists(path):
        return "absent", None
    try:
        with open(path, encoding="utf-8") as f:
            ann = json.load(f)
    except (OSError, ValueError):
        return "invalid", None
    status = validate(doc, ann) if isinstance(ann, dict) else "invalid"
    return status, (ann if status == "ok" else None)
