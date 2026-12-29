"""Report figures. Run: python3 -I figs.py <out_dir>"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from svg import Fig, MUTED, INK  # noqa: E402

OUT = sys.argv[1]


def fig_data():
    """图 3-4 数据组织：公开数据集 → 案例库、BM25 索引与模型权重。"""
    f = Fig(1200, 560)
    f.band(20, 20, 470, 520, "原始数据集", "gray")
    f.box(45, 70, 420, 200, ["LeCaRD（SIGIR 2021）", "107 个刑事查询案例", "10,700 篇候选判决（去重 9,088 篇）", "法律专家 0–3 级相关性标注", "覆盖 40 个罪名、刑法分则 6 章"], "blue", 18, True)
    f.box(45, 300, 420, 210, ["ELAM（SIGIR 2022，IOT-Match）", "4,985 对人工标注案例对", "三级相关：相关 / 部分相关 / 不相关", "附争议焦点、要件事实、案情事实理由", "覆盖刑法分则 8 章"], "teal", 18, True)
    f.arrow([(470, 170), (560, 170), (560, 280), (600, 280)])
    f.arrow([(470, 405), (560, 405), (560, 300), (600, 300)])
    f.text(530, 255, "统一整理", 15, MUTED)
    f.band(600, 20, 580, 520, "检索服务数据组织", "blue")
    f.box(625, 70, 530, 110, ["案例库", "每篇判决：案情、裁判结果、本院认为、全文"], "white", 18, True)
    f.box(625, 205, 530, 110, ["BM25 倒排索引", "字符二元组索引，在全库上召回候选"], "white", 18, True)
    f.box(625, 340, 530, 150, ["ERF 模型权重", "在专家标注上训练，", "在线对召回的候选逐句推理"], "white", 18, True)
    f.arrow([(890, 180), (890, 205)])
    f.arrow([(890, 315), (890, 340)])
    f.save(os.path.join(OUT, "fig-data.svg"))


def fig_system():
    """图 4-1 系统总体架构。"""
    f = Fig(1200, 890)
    W = 900
    f.band(20, 20, W, 140, "表现层（React 单页应用）", "gray")
    for i, s in enumerate(["类案检索工作台", "智能体对话", "检索报告", "设置与管理后台"]):
        f.box(45 + i * 218, 65, 200, 70, s, "white", 18)
    f.band(20, 185, W, 250, "平台服务层（Fastify）", "blue")
    row1 = ["账号与权限", "检索与历史接口", "会话与上下文绑定"]
    row2 = ["智能体运行时（10 个领域工具）", "引文核验关卡", "报告生成与脱敏审计"]
    for i, s in enumerate(row1):
        f.box(45 + i * 290, 230, 270, 75, s, "white", 18)
    for i, s in enumerate(row2):
        f.box(45 + i * 290, 330, 270, 75, s, "white", 18)
    f.band(20, 490, W, 160, "能力服务层", "violet")
    f.box(45, 535, 420, 90, ["检索服务 erf-server", "BM25 全库召回 · 句子切分 · 排序分档"], "white", 18, True)
    f.box(480, 535, 415, 90, ["ERF 句子级证据模型（GPU 实时推理）", "文书级得分 · 句子级双向证据"], "white", 18, True)
    f.band(20, 675, W, 195, "数据层", "teal")
    for i, s in enumerate([["案例库", "LeCaRD · ELAM 判决"], ["BM25 索引", "全库召回"], ["模型权重", "ERF · Criminal-BERT"], ["SQLite", "用户 / 历史 / 会话"]]):
        f.box(45 + i * 218, 720, 200, 85, s, "white", 18, True)
    f.text(470, 845, "每个用户独立目录：会话记录、上传材料、检索报告", 16, MUTED)
    f.band(950, 185, 230, 435, "外部服务", "amber")
    for i, s in enumerate([["北大法宝", "法条查证与核验"], ["大模型服务", "用户自选模型"], ["微信通道", "文字问答"]]):
        f.box(970, 235 + i * 125, 190, 95, s, "white", 18, True)
    f.line(20, 172, 1180, 172, "#BE123C")
    f.text(1178, 166, "信任边界：登录、同源校验、出口脱敏", 14, "#BE123C", anchor="end")
    f.line(20, 462, 920, 462, "#BE123C")
    f.text(918, 482, "信任边界：检索服务只对平台开放", 14, "#BE123C", anchor="end")
    f.arrow([(470, 135), (470, 230)])
    f.arrow([(470, 405), (470, 535)])
    f.arrow([(470, 625), (470, 720)])
    f.arrow([(920, 365), (970, 365)])
    f.save(os.path.join(OUT, "fig-system.svg"))


def fig_online():
    """图 5-2 在线检索流程：每次提问实时召回与推理。"""
    f = Fig(1200, 470)
    steps = [
        ("blue", ["① 输入案情", "自然语言描述", "案件事实"]),
        ("blue", ["② BM25 召回", "在全库判决中", "召回前 100 篇"]),
        ("violet", ["③ ERF 实时推理", "切句、与案情逐句配对", "交叉编码、门控注意力"]),
        ("violet", ["④ 排序分档", "按文书级得分", "高度相关 / 相关 / 可参考"]),
        ("teal", ["⑤ 结果展示", "裁判结果 · 关键句", "相似差异 · 证据强弱"]),
    ]
    w, gap, x0 = 206, 30, 20
    for i, (tone, lines) in enumerate(steps):
        x = x0 + i * (w + gap)
        f.box(x, 40, w, 140, lines, tone, 18, True)
        if i < len(steps) - 1:
            f.arrow([(x + w, 110), (x + w + gap, 110)])
    f.box(260, 260, 680, 150, ["⑥ 转入智能体对话（可选）", "读取关联检索 → 读取案例关键句 → 写类案对比", "→ 引文核验关卡 → 排版回答 → 一键生成检索报告"], "amber", 18, True)
    f.arrow([(1083, 180), (1083, 335), (940, 335)])
    f.text(600, 445, "每次提问都在线完成召回、句子级推理与排序，关键句由模型针对当前案情实时给出", 16, MUTED)
    f.save(os.path.join(OUT, "fig-online.svg"))


def fig_model():
    """图 5-1 ERF 模型架构：从数据到证据。"""
    f = Fig(1200, 900)
    # 数据
    f.band(20, 20, 1160, 150, "数据", "gray")
    f.box(45, 65, 330, 80, ["查询案情 q", "待检案件的事实描述"], "white", 18, True)
    f.box(400, 65, 330, 80, ["候选判决 d", "BM25 从全库召回的判决"], "white", 18, True)
    f.box(755, 65, 400, 80, ["文书级相关性标签 y", "法律专家标注，训练时使用"], "white", 18, True)
    # 切句与编码
    f.box(220, 205, 760, 70, "按句切分：d → 句子 s₁, s₂, …, sₖ, …；每句与 q 组成句对", "blue", 18)
    f.arrow([(210, 145), (210, 240), (220, 240)])
    f.arrow([(565, 145), (565, 205)])
    f.box(220, 305, 760, 70, "共享编码器（Criminal-BERT）：每个句对编码为句子表示 hₖ", "blue", 18)
    f.arrow([(600, 275), (600, 305)])
    # 两路
    f.band(20, 410, 570, 330, "左流：文书级证据（用于排序）", "violet")
    f.box(45, 460, 520, 70, "门控注意力：权重 aₖ，汇总为 h_bag = Σ aₖ hₖ", "white", 18)
    f.box(45, 555, 520, 70, "证据头：文书级证据 E⁺（相似）、E⁻（差异）", "white", 18)
    f.box(45, 650, 520, 70, "得分 score = (E⁺ + λ) / (E⁺ + E⁻ + 2λ)", "white", 18)
    f.arrow([(305, 530), (305, 555)])
    f.arrow([(305, 625), (305, 650)])
    f.band(610, 410, 570, 330, "右流：句子级证据（用于解释）", "teal")
    f.box(635, 460, 520, 70, "同一证据头作用于每个 hₖ，叠加有界残差校正", "white", 18)
    f.box(635, 555, 520, 70, "句子级证据 e⁺ₖ（支持相似）、e⁻ₖ（体现差异）", "white", 18)
    f.box(635, 650, 520, 70, "本篇归一化强度 → 关键句（立场、类别、强弱）", "white", 18)
    f.arrow([(895, 530), (895, 555)])
    f.arrow([(895, 625), (895, 650)])
    f.arrow([(450, 375), (305, 410), (305, 460)])
    f.arrow([(750, 375), (895, 410), (895, 460)])
    f.arrow([(565, 495), (635, 495)], label="伪权重路由", label_dy=-10)
    # 输出
    f.box(220, 775, 760, 95, ["输出", "文书级得分用于排序分档；句子级证据用于指出关键句、标明相似或差异"], "amber", 18, True)
    f.arrow([(305, 720), (305, 775)])
    f.arrow([(895, 720), (895, 775)])
    f.save(os.path.join(OUT, "fig-model.svg"))


def fig_agent():
    """图 6-1 智能体对比与核验关卡。"""
    f = Fig(1200, 520)
    f.box(20, 60, 200, 100, ["用户提问", "对比前 3 个案例"], "gray", 18, True)
    f.box(270, 40, 300, 140, ["智能体（大模型）", "读取关联检索", "读取案例关键句", "必要时补读原文"], "blue", 18, True)
    f.box(620, 40, 260, 140, ["提交类案对比", "结论 · 裁判结果", "相同点 · 差异", "可参考之处 · 待查事实"], "violet", 17, True)
    f.box(930, 20, 250, 300, ["引文核验关卡", "案例来源", "引文逐字可查", "不串案", "数字有据", "人名对应", "结构完整", "措辞不越权"], "amber", 17, True)
    f.arrow([(220, 110), (270, 110)])
    f.arrow([(570, 110), (620, 110)])
    f.arrow([(880, 110), (930, 110)])
    f.arrow([(1000, 320), (1000, 380), (750, 380), (750, 180)], dash=True, label="未通过：返回逐条错误，修改后重交", label_at=0.5, label_dy=-10)
    f.box(620, 420, 260, 80, ["代码排版回答", "案例名可点开"], "teal", 18, True)
    f.box(930, 420, 250, 80, ["一键生成", "类案检索报告"], "teal", 18, True)
    f.arrow([(1120, 320), (1120, 400), (750, 400), (750, 420)], label="通过", label_at=0.15, label_dy=-8)
    f.arrow([(880, 460), (930, 460)])
    f.save(os.path.join(OUT, "fig-agent.svg"))


def fig_crimes():
    """图 3-2 LeCaRD 查询案例在刑法分则各章的分布（一个查询可涉及多个罪名）。"""
    rows = [("第五章 侵犯财产罪", 6, 29), ("第六章 妨害社会管理秩序罪", 17, 51), ("第四章 侵犯公民人身权利、民主权利罪", 5, 17),
            ("第二章 危害公共安全罪", 4, 13), ("第三章 破坏社会主义市场经济秩序罪", 5, 9), ("第八章 贪污贿赂罪", 3, 4)]
    rows.sort(key=lambda r: -r[2])
    f = Fig(1200, 520)
    x0, bar_w, unit = 430, 620, 620 / 55
    f.text(x0, 40, "涉及的查询数", 16, MUTED, anchor="start")
    for i, (name, charges, n) in enumerate(rows):
        y = 70 + i * 68
        f.text(x0 - 16, y + 30, name, 17, anchor="end")
        f.parts.append(f'<rect x="{x0}" y="{y + 8}" width="{n * unit:.1f}" height="34" rx="4" fill="#1A56DB" opacity="{0.95 - i * 0.1:.2f}"/>')
        f.text(x0 + n * unit + 12, y + 31, f"{n} 个查询 · {charges} 个罪名", 16, MUTED, anchor="start")
    f.text(600, 500, "共 107 个查询、40 个罪名；27 个查询涉及多个罪名，故各章合计大于 107", 15, MUTED)
    f.save(os.path.join(OUT, "fig-crimes.svg"))


def hbars(f, rows, x0, y0, bar_w, row_h, vmax, fmt, color="#1A56DB", size=17):
    """横向条形：rows = [(名称, 数值, 附注)]；4px 圆角，数值写在条尾。"""
    unit = bar_w / vmax
    for i, (name, n, note) in enumerate(rows):
        y = y0 + i * row_h
        f.text(x0 - 16, y + row_h / 2 + 6, name, size, anchor="end")
        w = max(3.0, n * unit)
        f.parts.append(f'<rect x="{x0}" y="{y + row_h * 0.18:.1f}" width="{w:.1f}" height="{row_h * 0.64:.1f}" rx="4" fill="{color}"/>')
        f.text(x0 + w + 12, y + row_h / 2 + 6, fmt(n, note), 16, MUTED, anchor="start")


def fig_elam():
    """图 3-2 ELAM 案例在刑法分则各章的分布（按判决援引最多的分则条文归章）。"""
    rows = [("第六章 妨害社会管理秩序罪", 2310, 64), ("第三章 破坏社会主义市场经济秩序罪", 13, 9),
            ("第五章 侵犯财产罪", 12, 5), ("第四章 侵犯公民人身权利、民主权利罪", 12, 7),
            ("第二章 危害公共安全罪", 4, 2), ("第八章 贪污贿赂罪", 2, 2)]
    f = Fig(1200, 560)
    f.text(430, 40, "判决数", 16, MUTED, anchor="start")
    hbars(f, rows, 430, 60, 560, 64, 2310, lambda n, a: f"{n:,} 篇 · {a} 个条文")
    f.text(600, 470, "共 2,363 篇判决、4,985 对标注案例对；10 篇判决未援引刑法分则条文，未计入", 15, MUTED)
    f.text(600, 500, "第六章以扰乱公共秩序类为主：妨害公务、组织考试作弊、帮助信息网络犯罪活动、伪造证件印章等", 15, MUTED)
    f.save(os.path.join(OUT, "fig-elam.svg"))


def fig_dataset():
    """图 3-3 两个数据集的规模与标注等级分布。"""
    f = Fig(1200, 620)
    f.band(20, 20, 570, 580, "LeCaRD（刑事类案检索）", "blue")
    for i, (k, v) in enumerate([("查询案例", "107"), ("候选判决（去重）", "9,088"), ("专家标注对", "3,228"), ("罪名", "40")]):
        f.box(45 + (i % 2) * 265, 65 + (i // 2) * 95, 250, 80, [v, k], "white", 26, True)
    f.text(45, 292, "标注等级（查询—候选对数）", 17, MUTED, anchor="start")
    hbars(f, [("3 级", 1112, ""), ("2 级", 1056, ""), ("1 级", 638, ""), ("0 级", 422, "")],
          120, 310, 360, 64, 1112, lambda n, _: f"{n:,}", size=16)
    f.band(610, 20, 570, 580, "ELAM（可解释类案匹配）", "teal")
    for i, (k, v) in enumerate([("标注案例对", "4,985"), ("判决（去重）", "2,363"), ("平均句数 / 篇", "22.6"), ("解释维度", "3")]):
        f.box(635 + (i % 2) * 265, 65 + (i // 2) * 95, 250, 80, [v, k], "white", 26, True)
    f.text(635, 292, "标注等级（案例对数）", 17, MUTED, anchor="start")
    hbars(f, [("相关", 2059, ""), ("部分相关", 1321, ""), ("不相关", 1605, "")], 760, 310, 320, 64, 2059,
          lambda n, _: f"{n:,}", color="#0F766E", size=16)
    f.text(635, 540, "解释维度：争议焦点、要件事实、案情事实", 15, MUTED, anchor="start")
    f.save(os.path.join(OUT, "fig-dataset.svg"))


def fig_marks():
    """图 3-5 候选判决的句子级证据标注：关键句按事实类别统计。"""
    rows = [("犯罪行为", 14855), ("数额数量", 7214), ("到案与赔偿", 6678), ("手段方式", 5120), ("量刑情节", 4739),
            ("危害后果", 3128), ("主体身份", 2548), ("主观方面", 1633), ("犯罪对象", 1499)]
    f = Fig(1200, 680)
    f.text(250, 40, "关键句数", 16, MUTED, anchor="start")
    hbars(f, [(n, c, "") for n, c in rows], 250, 60, 720, 62, 14855, lambda n, _: f"{n:,}")
    f.text(600, 640, "3,228 篇候选判决共 47,414 句关键句，平均每篇 14.7 句；支持相似 28,633 句，体现差异 18,781 句", 15, MUTED)
    f.save(os.path.join(OUT, "fig-marks.svg"))


def fig_results():
    """图 8-1 LeCaRD 测试集 NDCG@30 对比。"""
    rows = [("ERF（本文）", 0.8359), ("Criminal-BERT", 0.7817), ("ELCR", 0.7766), ("BERT-ts-L1", 0.7743),
            ("SOUR", 0.7460), ("SAILER", 0.7258), ("Lawformer", 0.7044), ("condenser", 0.5629), ("co-condenser", 0.4773)]
    f = Fig(1200, 700)
    x0, bar_w = 300, 720
    f.text(x0, 40, "NDCG@30（20 个测试查询）", 16, MUTED, anchor="start")
    for i, (name, v) in enumerate(rows):
        y = 60 + i * 64
        mine = name.startswith("ERF")
        f.text(x0 - 16, y + 38, name, 17, anchor="end", weight="bold" if mine else "normal")
        w = v * bar_w
        f.parts.append(f'<rect x="{x0}" y="{y + 12}" width="{w:.1f}" height="40" rx="4" fill="{"#1A56DB" if mine else "#8C959F"}"/>')
        f.text(x0 + w + 12, y + 39, f"{v:.4f}", 16, INK if mine else MUTED, anchor="start", weight="bold" if mine else "normal")
    f.text(600, 670, "对比方法取自 ELCR 论文 [5] Table 3 中标注最干净的一档，与本文使用同一 LeCaRD 数据划分", 15, MUTED)
    f.save(os.path.join(OUT, "fig-results.svg"))


for fn in (fig_crimes, fig_elam, fig_dataset, fig_results, fig_data, fig_system, fig_online, fig_model, fig_agent):
    fn()
print("ok")
