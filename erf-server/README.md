# erf-server

法律案例检索后端：BM25 召回 100 篇，再由打分器重排并给出句子级证据。数据是真实的 LeCaRD（107 个查询，9,088 篇文书），划分沿用作者的 `elcr_eval_split.json`。基准模式只列 eval（9）和 test（20）查询，train（78）默认隐藏。

## 启动

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
.venv/bin/python scripts/build_store.py      # 一次性：从 LeCaRD 生成 runtime/store（约 170MB，已 gitignore）
.venv/bin/python -m erf_server               # http://127.0.0.1:30190
.venv/bin/python -m pytest tests -q
```

首次启动会建 BM25 倒排索引，缓存到 `runtime/bm25`（约 96MB，4 秒建完，峰值内存约 0.9GB），之后几秒内启动。

## 打分器

| 模式 | 条件 | 说明 |
|---|---|---|
| `lexical` | 默认（没配权重） | 词面演示打分器，无反向证据通道。接口的 `engine.label` 写明"ERF 权重未加载"。 |
| `erf` | `scorer.erf_weights` 和 `scorer.model_path`（Criminal-BERT 目录）都存在 | 加载 ERF。键名不一致直接报错，不会回落到随机头。 |

`scorer.mode: auto` 时两个文件都在才启用 ERF。配置在 `config.yaml`，也可用环境变量 `ERF_SCORER`、`ERF_WEIGHTS`、`ERF_MODEL_PATH`、`ERF_PORT`。拿到权重后只需填这两个路径并重启，`/health` 里 `models_loaded` 会变 true，并给出权重的 sha1。

**对权重的要求**：用干净标签训练，双流（`--stream dual`）、双向证据（`--evidence_direction dual`），句级切分 `--split_mode sentence --mil_k 64 --max_len_per_inst 128`，`--query_max_char 256 --max_len 512 --tau 0.1 --lambda_alpha 1.0`。这些与 `config.yaml` 的 `model` 段逐项对应，任何一项不同都会让得分和句子证据偏离训练时的分布，而加载本身不会报错。键名由严格加载检查。

## 接口

`GET /health` · `GET /api/v1/queries?split=eval|test|all&limit=` · `GET /api/v1/queries/{id}` · `GET /api/v1/case/{doc_id}` · `GET /api/v1/case/{doc_id}/annotations` · `POST /api/v1/retrieve` · `POST /api/v1/search`（`mode: benchmark|free`）· `POST /api/v1/evidence` · `POST /api/v1/feedback` · `GET /api/v1/metrics` · `GET /api/v1/report?query_id=`

- 每个响应带 `engine`（打分器、是否加载权重、中文标签、能力开关）。
- `/retrieve` 是平台用的主入口：`query_text`（用户案情）和 `query_id` 二选一，都给或都不给返回 422。给案情时先匹配最相近的可见案情，再取它的候选案例（LeCaRD 每个案情 30 篇有人工标注的文书，没有标注时取候选池前 30 篇），用同一个打分器按用户案情重排。返回 `matched`（`query_id`、`crime`、`similarity`、`close`）和 `candidates`，每项有 `rank`、`level`（前 20% high，接着 40% medium，其余 low；得分 ≤ 0 一律 low）、`score`、`meta`、`top_sentence`（全文切分里的序号 + 80 字内原文）。`label` 只在后端评测用，不要发给浏览器。
- `/evidence` 给全文每一句打分，`sentences[].index` 就是全文切分里的序号，并带 `level`（`e_pos` 相对本篇最大值：≥0.75 high，≥0.4 medium，其余 low）和 `neg_level`（`e_neg` 的同样分档，没有反方通道时为 null）。`top_support` 最多 10 句，`top_conflict` 最多 3 句。整篇得分、`E_pos`、`E_neg` 仍取模型实际读的前 64 句，不随全文打分改变排名。
- `/metrics` 只转发 `runtime/eval/*.json`，目录为空时返回 `{"available": false}`，不生成任何数字。
- 反馈追加写入 `runtime/feedback/feedback-YYYYMMDD.jsonl`。
- 训练查询在 search/evidence/retrieve 里返回 404（案情匹配也不会选到），设置 `ERF_ALLOW_TRAIN=1` 才放开。
- `/search` 里模型只读 `ajjbqk` 的前 64 个句子；每句最多读 128 字，更长的部分不参与打分。`/evidence` 的 `coverage.selection` 是 `full`。

## 结果缓存与预热

真实 ERF 权重在没有 GPU 的机器上很慢（Mac CPU 上一篇文书约 15 秒，一次检索要打 30 篇），所以 `/retrieve` 和 `/evidence` 的结果会写进 `runtime/cache/`（每条一个 gzip-JSON 文件，前面有 256 条的内存 LRU），重复请求直接读缓存。

- **键**：引擎指纹 + 案情文本（证据再加文书号）。指纹包含打分器名、权重 sha1、切分模式、K、每句最大字数、query 长度、max_len、τ、λ 和案例库大小，所以换权重或改参数后旧条目读不到，不会拿旧结果冒充新模型的结果。缓存文件损坏时按未命中处理并重算覆盖。重建案例库后建议删掉 `runtime/cache`。
- **开关**：`config.yaml` 的 `cache.enabled`、`cache.dir`；`/health` 里的 `cache` 带条目数和指纹信息（见下一节）。
- **预热脚本**：`python scripts/warmup.py [--queries N|all] [--evidence all|top:K] [--config 路径]`，对 29 个可见案情（顺序与 `GET /api/v1/queries?split=all` 相同）先做检索，再给每个候选算全文逐句证据。中断后重跑会跳过已缓存的条目，结束时打印新算数量、每篇文书的平均耗时和缓存占用。
- **推荐流程**：在有 GPU 的机器上用真实权重跑一遍预热，把整个 `runtime/cache` 目录打包拷到演示机器，演示机器上的 `config.yaml` 指向同一份权重（指纹里的权重 sha1 必须一致，否则整包读不到）。演示机器不需要 GPU。
- **模型预热**：`scorer.warmup_forward: true` 时，ERF 权重加载后会先跑一次极小的前向，首个真实请求不再多等。词面打分器不需要。

**案情相近时复用评测案情的结果**（`match.reuse_cached_ranking: true`）：用户输入的案情被判为 `close` 时，如果缓存里有它所对应评测案情自己的结果，`/retrieve` 直接返回那份排序，`/evidence` 直接返回那份逐句证据，只把 `query_text` 和 `matched`（相似度等）换成这次请求的。这意味着：用户写的案情和评测案情措辞不同时，排序和高亮是按评测案情的原文算的，不是按用户字句重新打分的；候选范围本来就由对上的评测案情决定，复用只影响这些候选之间的相对顺序和关键句。`close=false`（案例库里没有相近案情）永远不复用，按用户原文实时计算。要严格按用户原文打分，把 `reuse_cached_ranking` 设为 false。

## 预计算模式（`retrieve.live`）

`config.yaml` 的 `retrieve.live`（环境变量 `ERF_LIVE=0/1` 优先）决定服务能不能实时打分。仓库默认 `false`，因为演示机器没有 GPU。

- **live=false**：只回答缓存里已有的结果。`/retrieve`、`/evidence` 的结果先找精确命中，再找相近评测案情的复用；都没有就回 HTTP 409 `{"error":{"code":"precomputed_miss","message":"这段案情暂无预计算结果"}}`，不会去跑模型卡几分钟。`/search`、`/report` 这类要实时打分的研究接口同样回 409。
- **启动更轻**：live=false 且配置了权重路径时，不加载 417MB 权重、不 import torch、不做模型预热，启动只剩载入案例库和 BM25 索引。缓存键里的权重 sha1 由 `erf_server/precomputed.py` 取得：权重文件在就现算（结果按路径、大小、修改时间记在 `runtime/cache/weights-sha1.json`，之后启动不再重算），不在就读随缓存一起拷过去的 `runtime/cache/fingerprint.json`（`scripts/warmup.py` 预热结束时写入）。两者都没有时指纹为空，所有请求都读不到缓存。
- **live=true**：行为和以前一样，缓存未命中就实时打分并写缓存。有 GPU 的机器上改成 true（或 `ERF_LIVE=1`），并配好 `scorer.erf_weights`、`scorer.model_path`、`scorer.device: cuda`。
- **来源标记**：`/retrieve` 和 `/evidence` 的响应多一个顶层字段 `served_from`：`cache_exact`（案情原文或 `query_id` 对应的预计算结果）、`cache_reused`（相近案情复用了评测案情的排序）、`live`（这次实时打分）。`/health` 里 `live` 是当前模式，`cache` 带 `fingerprint`（指纹摘要前 12 位）、`ckpt_hash`、`ckpt_source`（file / manifest / none）、`K`、`split_mode`、`lam`。
- **覆盖检查**：`python scripts/demo_coverage.py` 不联网、不跑模型，核对指纹、29 个案情的缓存命中、候选案例原文能否读取、离线标注是否有效，以及平台 10 个示例实际会走哪条路径。细节见 `docs/演示预计算模式.md`。

## 离线标注

`python scripts/annotate.py` 给演示覆盖的候选案例（29 个案情的全部候选，约 800 篇）做规则式标注，写到 `runtime/annotations/<doc_id>.json`；`python scripts/check_annotations.py` 用当前案例库重新校验，有失效文件时退出码为 1。

- 标签：案发起因、参与人及行为、伤害行为、损伤结果、事后行为、影响比较的关键事实、裁判结果。每条是原文里的一个区间 `{tag, field, start, end, text}`，`field` 是 `ajjbqk` 或 `pjjg`，`text` 必须等于该字段的 `[start:end]`；裁判结果按被告人分条，多带一个 `subject`。
- 没找到的标签写进 `missing`（语义是「未见记载」），不猜。伤害类案件要求七项都查，其他案件只要求参与人及行为、事后行为、关键事实、裁判结果。
- `source_sha1` 是 `ajjbqk + "\0" + pjjg` 的 sha1；案例原文变了就是 `stale`。文件里 `reviewed: false` 表示规则初标、还没有人工审核，`generator: rule-v1`。
- 接口：`GET /api/v1/case/{doc_id}/annotations` 返回 `{doc_id, version, generator, reviewed, source_sha1, profile, items, missing}`。没有文件、`stale` 或校验不过都回 404，body 为 `{"error":{"code":"annotations_not_found",...},"stale":true|false}`。

## 输入长度

`search.free_text_max_chars: 6000` 是请求体上限，超过返回 422 `query_too_long`。`model.query_max_char: 256` 是模型打分时读到的案情长度（与训练一致）。展示、保存和对比用的都是用户的原文；模型只读案情的前 256 个字。案情相近而复用评测案情的预计算排序时，用户案情超出 256 字的部分同样没有参与打分，也不是按用户字句重算的。这里没有改动打分口径。

## 案情匹配

`config.yaml` 的 `match.min_similarity`（默认 0.06）：用户案情与最相近案情的相似度低于它时 `matched.close` 为 false，前端应提示"没有找到足够相近的案情"。相似度是字符 bigram 的 TF-IDF 余弦，案情里直接写了罪名（如"盗窃"）再加 0.15。当前是词面匹配：口语化且不含罪名的短句（"偷了一部手机"）相似度很低，会判为不够相近。
