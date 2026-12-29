// 用 Claude Haiku 5.5 给每个案情的候选案例做句子级关键句打标，结果写到 erf-server/marks/<query_id>.json。
//
// 用法（在 lcr-platform 目录下，需要 ANTHROPIC_API_KEY 或 ant auth login 的凭证）：
//   node tools/mark-key-sentences.ts --queries 5156            # 只跑指定案情，逐条实时请求
//   node tools/mark-key-sentences.ts --all --batch             # 全部 107 个案情，走 Batch 接口（半价），跑完自动写回
//   node tools/mark-key-sentences.ts --all --batch --dry-run   # 只统计要发多少请求，不调用接口
//   node tools/mark-key-sentences.ts --all --report            # 只检查打标覆盖情况，不调用接口
//
// 一般直接用 tools/run-marking.sh，它按「统计 → 试跑 → 全量 → 检查」的顺序调用本脚本。
// 环境变量：LCR_MARK_MODEL（默认 Claude Haiku 5.5）、LCR_MARK_CONCURRENCY（默认 8）、
// ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL（SDK 自己读取）。
//
// 已经写过且原文没变的候选会跳过；加 --force 全部重标。每篇输出整篇评分和逐句证据值（见 README「关键句打标」）。
// 句子按 。！？； 切分，模型只返回句子编号，起止位置由本脚本按原文计算（Unicode 码点），所以引文一定是原文。

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STORE = path.resolve(HERE, "../erf-server/runtime/store");
const OUT_DIR = path.resolve(HERE, "../erf-server/marks");
/**
 * 默认 Claude Haiku 5.5。当前中转网关用的是显示名「Claude Haiku 5.5」（官方 ID 是 claude-haiku-5-5，网关会报 503「无可用渠道」）。
 * 换别的网关时用 LCR_MARK_MODEL 指定。
 */
const MODEL = process.env.LCR_MARK_MODEL || "Claude Haiku 5.5";
const VERSION = 2;
const CONCURRENCY = Math.max(1, Number(process.env.LCR_MARK_CONCURRENCY) || 8);
/** 连续失败这么多篇就停下：多半是凭证、模型名或网关的问题，继续跑只会白白失败。 */
const MAX_CONSECUTIVE_FAILURES = 8;
/** 送给模型的案情字数上限（按句截断）。中位数约 6600 字，超长判决只标前一部分，结果里记 truncated。 */
const MAX_CHARS = 20000;
/** 与 erf-server/config.yaml 的 model 段保持一致：τ 和 λ。 */
export const TAU = 0.1;
export const LAMBDA = 1.0;

export const ASPECTS = ["犯罪行为", "手段方式", "犯罪对象", "数额数量", "危害后果", "主观方面", "主体身份", "量刑情节", "到案与赔偿"] as const;

interface Doc { ajName: string; ajjbqk: string; pjjg: string }
interface Query { query_id: string; text: string; crime: string[] }
export interface Sentence { id: number; start: number; end: number; text: string }

/** 一句关键句：模型给的 0–10 评分、ERF 式的证据值 e（未归一化）、以及归一化到本篇最大值的 support / conflict（0–1）。 */
export interface MarkedSentence {
  start: number;
  end: number;
  text: string;
  aspect: string;
  pos: number;
  neg: number;
  e_pos: number;
  e_neg: number;
  support: number;
  conflict: number;
}

export interface CandidateMarks {
  source_sha1: string;
  /** 整篇评分（0–10），对应 ERF 的 bag 级 E⁺ / E⁻。 */
  doc_pos: number;
  doc_neg: number;
  E_pos: number;
  E_neg: number;
  /** 整篇得分 (E⁺+λ)/(E⁺+E⁻+2λ)，用来排序，和 erf_scorer.py 的 score 一致。 */
  score: number;
  /** 案情超过 MAX_CHARS，只标了前面的句子。 */
  truncated: boolean;
  sentences: MarkedSentence[];
}

export interface QueryMarks { query_id: string; version: number; model: string; generated_at: string; candidates: Record<string, CandidateMarks> }

/** 按 。！？； 切句；位置是 Unicode 码点，和 erf-server 里 Python 的下标一致。 */
export function splitSentences(text: string): Sentence[] {
  const points = [...text];
  const out: Sentence[] = [];
  let begin = 0;
  const flush = (stop: number) => {
    let a = begin;
    let b = stop;
    while (a < b && /\s/u.test(points[a]!)) a += 1;
    while (b > a && /\s/u.test(points[b - 1]!)) b -= 1;
    if (b > a) out.push({ id: out.length + 1, start: a, end: b, text: points.slice(a, b).join("") });
  };
  for (let i = 0; i < points.length; i += 1) {
    if ("。！？；".includes(points[i]!)) {
      flush(i + 1);
      begin = i + 1;
    }
  }
  flush(points.length);
  return out;
}

export function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

const SYSTEM = `你是刑事案件类案比对的标注员。给你一段待检案情和一篇候选刑事判决的案情部分（已按句编号），只输出 JSON，完成两件事。

一、整篇评分 doc_pos、doc_neg（0 到 10 的整数）
- doc_pos：候选案情整体支持「与待检案情相似」的程度。罪名相同、行为方式、对象、数额、后果一致越多，分越高。0 表示完全不支持，10 表示几乎一致。
- doc_neg：候选案情整体体现「与待检案情不同」的程度。只算会改变参考判断的差异（次数、数额档次、前科累犯、主从、销赃、是否当场起获、对象不同等）。0 表示没有实质差异，10 表示差异很大。

二、关键句 key_sentences
只列与比较有关的句子：支持相似的（pos ≥ 3）或体现差异的（neg ≥ 3）。没有列出的句子视为无关。每句给：
- id：句子编号，必须来自给出的列表。
- pos：0 到 10，这句支持相似的强度。与待检案情可比的事实越直接、越具体，分越高（行为、对象、数额、后果、到案方式、赔偿、前科等）。
- neg：0 到 10，这句体现差异的强度。会改变可比性的事实越明确，分越高。
- aspect：从 犯罪行为、手段方式、犯罪对象、数额数量、危害后果、主观方面、主体身份、量刑情节、到案与赔偿 中选最贴切的一个。

规则：
- 只依据给出的文字，不补充常识，不改写原文，不写理由。
- 不标只列证据名称的句子（如「有证人证言、书证等证据证实」）和纯程序性句子。
- 同一事实在「公诉机关指控」和「经审理查明」里各写一遍时，只标法院查明的那句；只有指控里写了才标指控的。`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["doc_pos", "doc_neg", "key_sentences"],
  properties: {
    doc_pos: { type: "integer" },
    doc_neg: { type: "integer" },
    key_sentences: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "pos", "neg", "aspect"],
        properties: {
          id: { type: "integer" },
          pos: { type: "integer" },
          neg: { type: "integer" },
          aspect: { type: "string", enum: [...ASPECTS] },
        },
      },
    },
  },
} as const;

function userPrompt(query: Query, doc: Doc, sentences: Sentence[]): string {
  const numbered = sentences.map((s) => `[${s.id}] ${s.text}`).join("\n");
  return `【待检案情】\n${query.text}\n\n【候选案例】${doc.ajName}\n【候选案情，按句编号】\n${numbered}`;
}

export function requestParams(query: Query, doc: Doc, sentences: Sentence[]): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA as unknown as Record<string, unknown> } },
    messages: [{ role: "user", content: userPrompt(query, doc, sentences) }],
  };
}

/** 0–10 的评分映射到 ERF 里 tanh 之后的值 t ∈ [-1, 1]：评分 0 → -1，评分 10 → 1。 */
export function ratingToT(rating: number): number {
  return (clampRating(rating) / 10) * 2 - 1;
}

/** ERF 的证据值：e = exp(t / τ)，与 erf_scorer.py 的 _ev() 一致（t 为 tanh 之后的值）。 */
export function evidence(t: number): number {
  return Math.exp(t / TAU);
}

/** ERF 的整篇得分：(E⁺ + λ) / (E⁺ + E⁻ + 2λ)。 */
export function bagScore(ePos: number, eNeg: number, lam = LAMBDA): number {
  return (ePos + lam) / (ePos + eNeg + 2 * lam);
}

/** 网关不保证按 schema 输出类型：数字可能是字符串（"3"），这里统一转成 0–10 的整数。 */
function clampRating(value: unknown): number {
  const n = typeof value === "string" ? Number(value.trim()) : value;
  return typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.min(10, Math.round(n))) : 0;
}

function toId(value: unknown): number {
  const n = typeof value === "string" ? Number(value.trim()) : value;
  return typeof n === "number" && Number.isInteger(n) ? n : NaN;
}

/** 有效数字保留 6 位，避免 JSON 里一串长小数。 */
function sig(x: number): number {
  return Number(x.toPrecision(6));
}

/** 按句截断到 MAX_CHARS 个字符：只保留完整的句子。 */
export function limitSentences(all: Sentence[], maxChars: number = MAX_CHARS): { kept: Sentence[]; truncated: boolean } {
  const kept: Sentence[] = [];
  for (const s of all) {
    if (s.end > maxChars) return { kept, truncated: true };
    kept.push(s);
  }
  return { kept, truncated: false };
}

/**
 * 把模型的评分还原成 ERF 式的证据值。
 * 句子：e⁺ = exp(t(pos)/τ)、e⁻ = exp(t(neg)/τ)；归一化 support = e⁺ / 本篇最大的 e⁺（同 erf-server 的 level_of）。
 * 整篇：E⁺、E⁻ 同样取值，score 用 bagScore。模型没列出的句子视为 0 分。
 */
export function toMarks(raw: unknown, sentences: Sentence[], sourceSha1: string, truncated = false): CandidateMarks {
  const value = raw as { doc_pos?: unknown; doc_neg?: unknown; key_sentences?: Array<{ id?: unknown; pos?: unknown; neg?: unknown; aspect?: unknown }> };
  const byId = new Map(sentences.map((s) => [s.id, s]));
  const seen = new Set<number>();
  const rows: Array<{ s: Sentence; pos: number; neg: number; aspect: string; ePos: number; eNeg: number }> = [];
  for (const item of value.key_sentences ?? []) {
    const s = byId.get(toId(item.id));
    if (!s || seen.has(s.id)) continue;
    seen.add(s.id);
    const pos = clampRating(item.pos);
    const neg = clampRating(item.neg);
    const aspect = (ASPECTS as readonly string[]).includes(item.aspect as string) ? (item.aspect as string) : "犯罪行为";
    rows.push({ s, pos, neg, aspect, ePos: evidence(ratingToT(pos)), eNeg: evidence(ratingToT(neg)) });
  }
  // 归一化的分母只算本篇列出的句子；某一方全部为 0 分时，那一方不给支持（记 0），避免把噪声放大成 1。
  const maxPos = Math.max(0, ...rows.map((r) => r.ePos));
  const maxNeg = Math.max(0, ...rows.map((r) => r.eNeg));
  const anyPos = rows.some((r) => r.pos > 0);
  const anyNeg = rows.some((r) => r.neg > 0);
  const marked: MarkedSentence[] = rows
    .map((r) => ({
      start: r.s.start,
      end: r.s.end,
      text: r.s.text,
      aspect: r.aspect,
      pos: r.pos,
      neg: r.neg,
      e_pos: sig(r.ePos),
      e_neg: sig(r.eNeg),
      support: anyPos && maxPos > 0 ? Number((r.ePos / maxPos).toFixed(4)) : 0,
      conflict: anyNeg && maxNeg > 0 ? Number((r.eNeg / maxNeg).toFixed(4)) : 0,
    }))
    .sort((a, b) => a.start - b.start);
  const docPos = clampRating(value.doc_pos);
  const docNeg = clampRating(value.doc_neg);
  const E_pos = evidence(ratingToT(docPos));
  const E_neg = evidence(ratingToT(docNeg));
  return {
    source_sha1: sourceSha1,
    doc_pos: docPos,
    doc_neg: docNeg,
    E_pos: sig(E_pos),
    E_neg: sig(E_neg),
    score: Number(bagScore(E_pos, E_neg).toFixed(6)),
    truncated,
    sentences: marked,
  };
}


function textOf(message: Anthropic.Message): string {
  if (message.stop_reason === "refusal") throw new Error("模型拒绝了这条请求");
  if (message.stop_reason === "max_tokens") throw new Error("输出被 max_tokens 截断");
  const block = message.content.find((b): b is Anthropic.TextBlock => b.type === "text");
  if (!block) throw new Error("响应里没有文本");
  return block.text;
}

/**
 * 模型的输出应当是一个 JSON 对象；中转网关有时不执行 output_config，会包一层 ```json 代码块或前后加说明。
 * 这里取出第一个 { 到最后一个 } 之间的内容解析，失败就抛错（外层会重试）。
 */
export function parseModelJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("输出里没有 JSON 对象");
  return JSON.parse(text.slice(start, end + 1));
}

function readJson<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(STORE, name), "utf8")) as T;
}

function loadExisting(qid: string): QueryMarks {
  const file = path.join(OUT_DIR, `${qid}.json`);
  // 旧版本（v1，没有证据值）的文件不复用：整份重标。
  if (fs.existsSync(file)) {
    const old = JSON.parse(fs.readFileSync(file, "utf8")) as QueryMarks;
    if (old.version === VERSION) return old;
  }
  return { query_id: qid, version: VERSION, model: MODEL, generated_at: "", candidates: {} };
}

function save(marks: QueryMarks): void {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  marks.generated_at = new Date().toISOString().slice(0, 10);
  const file = path.join(OUT_DIR, `${marks.query_id}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(marks, null, 1));
  fs.renameSync(`${file}.tmp`, file);
}

interface Job { qid: string; docId: string; customId: string; sentences: Sentence[]; truncated: boolean; sourceSha1: string; params: Anthropic.MessageCreateParamsNonStreaming }

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => args.includes(name);
  const listArg = args[args.indexOf("--queries") + 1];
  const queries = readJson<Query[]>("queries.json");
  const labels = readJson<Record<string, Record<string, number>>>("labels.json");
  console.log("读取案例库…");
  const docs = readJson<Record<string, Doc>>("docs.json");
  const wanted = flag("--all") ? queries : queries.filter((q) => (args.includes("--queries") ? listArg!.split(",") : []).includes(q.query_id));
  if (wanted.length === 0) throw new Error("用 --queries 5156,330 指定案情，或用 --all");

  const books = new Map<string, QueryMarks>();
  const jobs: Job[] = [];
  for (const query of wanted) {
    const book = loadExisting(query.query_id);
    books.set(query.query_id, book);
    for (const docId of Object.keys(labels[query.query_id] ?? {})) {
      const doc = docs[docId];
      if (!doc?.ajjbqk?.trim()) continue;
      const sourceSha1 = sha1(doc.ajjbqk);
      if (!flag("--force") && book.candidates[docId]?.source_sha1 === sourceSha1) continue;
      const { kept, truncated } = limitSentences(splitSentences(doc.ajjbqk));
      jobs.push({ qid: query.query_id, docId, customId: `q${query.query_id}-d${docId}`, sentences: kept, truncated, sourceSha1, params: requestParams(query, doc, kept) });
    }
  }
  if (flag("--report")) {
    report(wanted, labels, docs, books);
    return;
  }
  const chars = jobs.reduce((sum, job) => sum + (job.params.messages[0]!.content as string).length, 0);
  console.log(`${wanted.length} 个案情，${jobs.length} 篇候选待标注，输入约 ${(chars / 10000).toFixed(1)} 万字`);
  if (flag("--dry-run") || jobs.length === 0) return;

  const client = new Anthropic({ maxRetries: 5 });
  const record = (job: Job, raw: string) => {
    const book = books.get(job.qid)!;
    book.candidates[job.docId] = toMarks(parseModelJson(raw), job.sentences, job.sourceSha1, job.truncated);
    save(book); // 每标完一篇就落盘，中途断掉重跑只补缺的
  };
  let failed = 0;
  if (flag("--batch")) {
    const byId = new Map(jobs.map((job) => [job.customId, job]));
    const batch = await client.messages.batches.create({ requests: jobs.map((job) => ({ custom_id: job.customId, params: job.params })) });
    console.log(`已提交 Batch ${batch.id}，等待完成…`);
    let status = batch;
    while (status.processing_status !== "ended") {
      await new Promise((resolve) => setTimeout(resolve, 60_000));
      status = await client.messages.batches.retrieve(batch.id);
      console.log(`  ${status.processing_status}：完成 ${status.request_counts.succeeded}，失败 ${status.request_counts.errored}，处理中 ${status.request_counts.processing}`);
    }
    for await (const result of await client.messages.batches.results(batch.id)) {
      const job = byId.get(result.custom_id);
      if (!job) continue;
      try {
        if (result.result.type !== "succeeded") throw new Error(result.result.type);
        record(job, textOf(result.result.message));
      } catch (error) {
        failed += 1;
        console.error(`  ${job.customId} 失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } else {
    let next = 0;
    let done = 0;
    let streak = 0;
    let usageIn = 0;
    let usageOut = 0;
    const worker = async () => {
      while (next < jobs.length && streak < MAX_CONSECUTIVE_FAILURES) {
        const job = jobs[next++]!;
        try {
          // 输出偶尔不是合法 JSON：同一篇最多请求 3 次，只重试解析失败的情况（接口错误由 SDK 自己重试）。
          let lastParseError: unknown = null;
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            const message = await client.messages.create(job.params);
            usageIn += message.usage.input_tokens;
            usageOut += message.usage.output_tokens;
            try {
              record(job, textOf(message));
              lastParseError = null;
              break;
            } catch (parseError) {
              lastParseError = parseError;
            }
          }
          if (lastParseError) throw lastParseError;
          streak = 0;
          done += 1;
          const marked = books.get(job.qid)!.candidates[job.docId]!;
          console.log(`  [${done}/${jobs.length}] ${job.customId}：得分 ${marked.score}，关键句 ${marked.sentences.length} 句`);
        } catch (error) {
          failed += 1;
          streak += 1;
          console.error(`  ${job.customId} 失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    console.log(`用量：输入 ${usageIn} tokens，输出 ${usageOut} tokens`);
    if (streak >= MAX_CONSECUTIVE_FAILURES) {
      console.error(`连续 ${streak} 篇失败，已停止。检查 ANTHROPIC_API_KEY、ANTHROPIC_BASE_URL 和 LCR_MARK_MODEL（当前 ${MODEL}）后重跑。`);
    }
  }
  for (const book of books.values()) if (Object.keys(book.candidates).length > 0) save(book);
  console.log(`写入 ${OUT_DIR}；失败 ${failed} 篇（重跑同一命令只补失败和缺的）`);
  if (failed > 0) process.exitCode = 1;
}

/** 覆盖检查：标了多少篇、被截断多少篇、平均关键句数、支持和差异证据值的分布。 */
function report(wanted: Query[], labels: Record<string, Record<string, number>>, docs: Record<string, Doc>, books: Map<string, QueryMarks>): void {
  let total = 0;
  let marked = 0;
  let sentences = 0;
  let truncated = 0;
  let emptyDocs = 0;
  const missingQueries: string[] = [];
  for (const query of wanted) {
    const book = books.get(query.query_id)!;
    const docIds = Object.keys(labels[query.query_id] ?? {}).filter((d) => docs[d]?.ajjbqk?.trim());
    let ok = 0;
    for (const docId of docIds) {
      const cand = book.candidates[docId];
      if (!cand || cand.source_sha1 !== sha1(docs[docId]!.ajjbqk)) continue;
      ok += 1;
      sentences += cand.sentences.length;
      if (cand.truncated) truncated += 1;
      if (cand.sentences.length === 0) emptyDocs += 1;
    }
    total += docIds.length;
    marked += ok;
    if (ok < docIds.length) missingQueries.push(`${query.query_id}（${ok}/${docIds.length}）`);
  }
  console.log(`已标注 ${marked}/${total} 篇候选；按句截断的 ${truncated} 篇；没有关键句的 ${emptyDocs} 篇`);
  console.log(`平均每篇 ${marked ? (sentences / marked).toFixed(1) : 0} 句关键句`);
  if (missingQueries.length) {
    console.log(`未标完的案情 ${missingQueries.length} 个：${missingQueries.slice(0, 30).join("、")}${missingQueries.length > 30 ? "…" : ""}`);
    process.exitCode = 2;
  } else console.log("全部案情已标完。重启 erf-server 后生效。");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    if (error instanceof Anthropic.AuthenticationError) console.error("没有可用的 Anthropic 凭证：设置 ANTHROPIC_API_KEY，或先运行 ant auth login");
    else if (error instanceof Anthropic.APIError) console.error(`接口错误 ${error.status}：${error.message}`);
    else console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
