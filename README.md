# ERF 类案检索智能体

> 开源地址：https://github.com/yangqxuan-work/lcr-platform

输入一段待检案情，系统检索相似判决，逐句给出"哪几句话支持相似、哪几句话相反"的证据，再由智能体写出引文经过核验的类案对比和报告。

输出是检索线索，不构成法律意见。

三个部分：

```text
lcr-platform/
├─ erf-server/      检索服务（Python / FastAPI，端口 30190）：BM25 召回 100 篇，再用打分器重排并给出句级证据
├─ server/          平台后端（Fastify，端口 30280）：账号、会话、检索接口和检索历史、智能体运行时、类案检索工具、核验关卡、报告
├─ apps/web/        前端（Vite + React）：检索工作台 + 智能体对话
├─ packages/shared/ 前后端共用的接口类型
├─ agent/           智能体的系统提示词、提示模板和技能
└─ data/            运行时数据（账号库、各用户会话与 Key、审计），不入库
```

前端和智能体运行时基于 pi-web 和 Pi（`@earendil-works/pi-coding-agent`）改造。

## 本机运行

需要 Node 24 和 Python 3.10 以上。

### 1. 检索服务

```bash
cd erf-server
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python scripts/build_store.py    # 第一次：把 LeCaRD 建成可检索的库（约 96MB 缓存）
.venv/bin/python -m erf_server             # http://127.0.0.1:30190
```

打分器在 `erf-server/config.yaml` 里选，也可以用环境变量 `ERF_SCORER`、`ERF_WEIGHTS`、`ERF_MODEL_PATH` 覆盖：

| `scorer`          | 含义                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `lexical`（默认） | 词面演示打分器。没有 ERF 权重也能把整条链路跑通，界面会写明"ERF 权重未加载"，没有反方证据通道 |
| `erf`             | 加载 ERF 权重和 Criminal-BERT，输出带正反两路证据的句级打分                                   |

**ERF 权重和评测结果待传入。** 在拿到权重文件前，界面上的指标页显示"评测指标待传入"，不展示任何数字。

### 2. 平台

```bash
npm install
npm run admin -- create-admin --email <邮箱> --name <名字>   # 第一次：建管理员，按提示输入两遍密码
npm run dev:server    # http://127.0.0.1:30280
npm run dev:web       # http://localhost:5273，/api 自动转给后端；打开这个地址
```

不改前端时，构建一次，由后端直接提供页面：

```bash
npm run build && npm start    # http://127.0.0.1:30280
```

### 3. 管理后台

管理员登录后访问 `/admin`，或从左侧底部的「管理后台」入口进入。当前后台包含概览、用户、邀请码、注册设置和审计日志。管理员账号只保存在服务端数据库，密码以哈希形式保存。

```bash
npm run admin -- users
npm run admin -- create-admin --email <邮箱> --name <名字>
```

### 4. 模型

智能体用的大模型目录在 `data/system/providers.json`（只放接口地址和模型名，不放 Key）。每位用户在界面的"设置 → 我的 Key"里填自己的 Key，Key 只存在服务进程的内存里。

## 使用

- **检索工作台**：粘贴一段案情（或点一个示例案情），左边是按相关程度排好的案例，右边是选中案例的全文，其中与案情相关的句子按"高度相关 / 相关 / 可参考"标出，并可以反馈"有用 / 没用"。每次检索都存进检索历史，之后可以再打开、再看案例、删除。
- **智能体对话**：让智能体检索、取证、写对比。它写的每条对比必须附逐字引文，系统会核对引文确实出现在案例原文和案情里，数字和金额也要出现在引文里，核对不过会退回重写。对话里只有分析和结论。

## 接口与浏览器能看到什么

浏览器只走 `/api/legal/*`，都要登录。检索服务（erf-server）只由平台后端访问，浏览器碰不到。

| 接口                                        | 作用                                                      |
| ------------------------------------------- | --------------------------------------------------------- |
| `GET /api/legal/examples`                 | 示例案情：按不同罪名优先选取，使用完整案情，进程内只取一次  |
| `POST /api/legal/retrieve`                | 按案情检索，`{text}` 2 到 6000 字（超出返回 400 `legal_text_too_long`）；结果带来源 `source`，同时存入检索历史；预计算模式下没有缓存时返回 409 `legal_precomputed_miss` |
| `GET /api/legal/history`                  | 我的检索历史，最近 100 条，按时间倒序                     |
| `GET /api/legal/history/:id`              | 取回一次检索                                              |
| `DELETE /api/legal/history/:id`           | 删除一条，返回 204                                        |
| `GET /api/legal/history/:id/cases/:docId` | 案例详情：只有两块数据源原文，完整裁判结果 `judgement` 和完整案情 `facts`（缺字段为空字符串），只读案例原文，不再调用检索服务的 `/evidence` |
| `POST /api/legal/feedback`                | 对某次检索或某个案例反馈有用 / 没用                       |

检索历史存在平台库的 `legal_searches` 表：案情原文、罪名、是否有足够相近的案例、命中案例列表和来源 `source`（`exact` 预计算命中 / `reused` 沿用相近样例的预计算排序 / `live` 实时检索 / `history` 来源不详的旧记录）。每个用户最多留 200 条，只能读写自己的。

浏览器和对话里能看到：案例名、案情原文、案例原文、相关程度（高度相关 / 相关 / 可参考）、裁判结果、案例全文。看不到也不会收到：分数、概率、引擎和打分器名称、候选池大小、权重参数、已读字数、评测标注、评测案情编号和数据划分。对话里工具的参数和结果正文同样被脱敏，只有生成的报告文件路径会回传。`server/test/legal-routes.test.ts` 逐个接口检查响应里没有这些字段。

### 法条检索（北大法宝，可选）

不配置就不启用，类案检索照常工作，对话里问法条时说明暂时查不了。启用方法：把北大法宝的 MCP 配置文件（JSON，里面要有 `mcpServers["pkulaw-search"]` 的 `url` 和 `headers.Authorization`）放在仓库之外，启动平台后端时指向它：

```bash
LCR_PKULAW_CONFIG=/path/to/北大法宝.md node src/main.ts   # 在 server/ 下
```

| 环境变量                          | 含义                                                   | 默认 |
| --------------------------------- | ------------------------------------------------------ | ---- |
| `LCR_PKULAW_CONFIG`             | 配置文件路径；不设置就是关闭                           | 无   |
| `LCR_PKULAW_MAX_CALLS_PER_HOUR` | 每小时最多访问北大法宝多少次，用完后法条部分暂时不显示 | 300  |

- **只在用户明确问法条时才查**：结果页不再带法条，也没有对应的浏览器接口；法条只通过对话工具按需查询。
- **对话工具**：启用后智能体多三个工具：`erf_find_statutes`（按案情查候选法条）、`erf_get_statute`（按法规名和条号精确查）、`erf_verify_statutes`（核验要引用的法条，没通过的不能写进回答，通过的进入检索报告的「用户询问的法条」一节）。
- **积分**：每次真实访问北大法宝都会消耗积分。同一段案情一小时内走本地缓存，不重复扣；每小时次数有上限（见上表）。每次检索法条一次，每次核验一次。
- **浏览器看不到**：Token、积分、上游返回的错误文字、内部编号都不会出现在浏览器和大模型的输入里。浏览器只收到法规名、条号、效力层级、条文原文、制定机关和北大法宝原文链接；链接只接受 `https://www.pkulaw.com/` 开头的。Token 只在第一次调用时读进内存，不写日志。
- 测试：`server/test/pkulaw.test.ts`（客户端、缓存、次数、错误不带 Token）和 `server/test/legal-statutes.test.ts`（三个工具、报告）。

## 关键句打标

每个案情的候选案例由 Claude Haiku 5.5 逐句打标：给整篇打 0–10 的支持相似分和差异分，再给每个关键句打支持和差异的强度（0–10）和事实类别（犯罪行为、手段方式、犯罪对象、数额数量、危害后果、主观方面、主体身份、量刑情节、到案与赔偿）。证据值的算法和 erf_scorer.py 一致：e = exp(t/τ)，τ = 0.1，整篇得分 (E⁺+λ)/(E⁺+E⁻+2λ)，λ = 1；句子证据按本篇最强一句归一化成 0–1 的强度。候选按整篇得分排序，分档同 ERF（前 1/5 高度相关，接着 2/5 相关，其余可参考）。模型只返回句子编号，起止位置由脚本按原文计算，所以关键句一定是原文。

```bash
export ANTHROPIC_API_KEY=...            # 走中转网关时再设 ANTHROPIC_BASE_URL
tools/run-marking.sh                    # 统计 → 试跑 330 号案情 → 确认后全量 → 覆盖检查
tools/run-marking.sh --report           # 只看还有哪些没标完
LCR_MARK_MODEL=<模型名> tools/run-marking.sh   # 网关没有 claude-haiku-5-5 时换模型
```

中途断了直接重跑，已标好的会跳过；连续 8 篇失败会自动停下（多半是凭证、网关或模型名的问题）。

结果写在 `erf-server/marks/<query_id>.json`，重启 erf-server 生效。有打标的案情（含训练集）都能被匹配，候选按整篇得分排序；没有打标的案情沿用原来的排序和 `demo/sentence-marks.json`。智能体对比时只读裁判结果和关键句，关键句不够才读原文。

## 检查

```bash
npm run typecheck    # 后端、前端、共享类型
npm test             # 后端 286 个测试 + 前端 72 个测试
```

检索服务的接口可以直接看：`GET http://127.0.0.1:30190/health`、`GET /api/v1/queries`，逐案报告页 `GET /api/v1/report?query_id=<id>`。

## 管理命令

`npm run admin` 不带参数会列出全部命令：

```bash
npm run admin -- users                                   # 列出账号
npm run admin -- approve <邮箱>                          # 审核通过
npm run admin -- disable <邮箱>                          # 停用，立即下线；enable 重新启用
npm run admin -- reset-password <邮箱>
npm run admin -- create-invite --uses 1 --days 7 --note 张三   # 邀请码只显示这一次
npm run admin -- registration --mode open --approval on  # 开放自助注册，需审核
npm run admin -- registration --domains example.com      # 限定邮箱域名；--domains "" 不限
```

## 运行参数

| 变量                  | 默认                       | 说明                                       |
| --------------------- | -------------------------- | ------------------------------------------ |
| `LCR_HOST`          | `127.0.0.1`              | 给局域网同事试用时设 `0.0.0.0`           |
| `LCR_PORT`          | `30280`                  |                                            |
| `LCR_ERF_URL`       | `http://127.0.0.1:30190` | 检索服务地址                               |
| `LCR_DATA_DIR`      | `./data`                 | 数据库等运行数据，不入库                   |
| `LCR_ALLOWED_HOSTS` | 空                         | 本机名和 IP 之外允许访问的主机名，逗号分隔 |
| `LCR_COOKIE_SECURE` | 空                         | 启用 HTTPS 后设 `1`                      |
| `LCR_WEB_DIST`      | `apps/web/dist`          | 前端构建产物                               |
| `LCR_WECHAT_CHANNEL` | 空                       | 设为 `ilink` 才启用设置里的「微信连接」，审计结论和验证范围见 `docs/微信接入.md` |

## 边界

- 检索结果和对比只是线索：不预测判决，不给量刑建议，界面和报告里的断言式措辞（"应当判处""必然"等）会被核验关卡拒绝。
- 智能体只能用六个类案检索工具（检索、读关联检索、读案例原文、提交对比、生成报告、记录反馈），没有命令行、没有联网搜索，文件访问限制在用户自己的目录内。
- 用户看到的只有相关程度和原文句子，不展示任何打分或检索内部参数。

### 对话和检索的关联

对话命令可以带 `legal_context: { history_id, doc_id? }`（`POST /api/agent/new` 和 `POST /api/agent/:id` 的 prompt 类命令都支持）。服务端只认当前用户自己的检索记录和其中的案例（别人的、不存在的、案例不在这次检索里的，一律 404，消息不会发出）；绑定写在 `legal_session_context` 表，会话重新打开后自动恢复，会话删除时一并删除。换一个 `history_id` 就是一次新的绑定，旧的案例、原文和核验结果全部作废。可见消息里不需要再贴案情，智能体用 `erf_read_context` 读案情原文和候选案例，用 `erf_read_case` 按段落读案例原文（一次最多约 5000 字）。
