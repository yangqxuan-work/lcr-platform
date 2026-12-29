import { parentPort, workerData } from "node:worker_threads";
import { docxText } from "./docx.ts";
import { pdfText } from "./pdf.ts";

// 在单独的线程里取文字：解析外来文件很吃 CPU，放在主线程会卡住所有人的对话。
// 线程出问题（死循环、内存爆掉）时由 text.ts 直接结束它。

export interface TextJob {
  kind: "pdf" | "docx";
  data: Uint8Array;
  maxChars: number;
}

export type TextJobResult = { ok: true; text: string } | { ok: false; message: string };

async function run(job: TextJob): Promise<string> {
  const buf = Buffer.from(job.data.buffer, job.data.byteOffset, job.data.byteLength);
  return job.kind === "pdf" ? pdfText(buf, job.maxChars) : docxText(buf, job.maxChars);
}

const job = workerData as TextJob;
run(job).then(
  (text) => parentPort!.postMessage({ ok: true, text } satisfies TextJobResult),
  (error: unknown) =>
    parentPort!.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error) } satisfies TextJobResult),
);
