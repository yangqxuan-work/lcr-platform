import os from "node:os";
import { Worker } from "node:worker_threads";
import type { TextJob, TextJobResult } from "./text-worker.ts";

// 把附件转成纯文本，给助手读：md、txt 直接解码，pdf、docx 放到工作线程里解析。
// 同时解析的线程数有上限，多人一起上传时排在后面的稍等一下，不会把整台机器的 CPU 占满。

export class ExtractError extends Error {}

/** 转出来的文字最多这么多字，再长助手也读不完。 */
export const MAX_EXTRACTED_CHARS = 1_000_000;
const WORKER_TIMEOUT_MS = 60_000;
const WORKER_MEMORY_MB = 512;
const MAX_WORKERS = Math.max(1, Math.min(4, os.availableParallelism() - 1));

let running = 0;
const waiting: (() => void)[] = [];

async function acquire(): Promise<void> {
  if (running < MAX_WORKERS) {
    running++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function release(): void {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

function runWorker(job: TextJob): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./text-worker.ts", import.meta.url), {
      workerData: job,
      transferList: [job.data.buffer as ArrayBuffer],
      resourceLimits: { maxOldGenerationSizeMb: WORKER_MEMORY_MB },
    });
    let settled = false;
    const finish = (error: Error | null, text?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(error);
      else resolve(text ?? "");
    };
    const timer = setTimeout(() => finish(new ExtractError("处理超时")), WORKER_TIMEOUT_MS);
    worker.once("message", (result: TextJobResult) => {
      if (result.ok) finish(null, result.text);
      else finish(new ExtractError(result.message));
    });
    worker.once("error", (error) => finish(new ExtractError(error.message)));
    worker.once("exit", (code) => finish(new ExtractError(`解析线程意外退出（${code}）`)));
  });
}

/** 解析 pdf 或 docx，返回整理过的纯文本（可能是空字符串）。 */
export async function extractDocumentText(kind: "pdf" | "docx", buf: Buffer, maxChars = MAX_EXTRACTED_CHARS): Promise<string> {
  // 复制一份交给线程：Buffer 可能和别的数据共用一块内存，不能直接转移。
  const data = new Uint8Array(buf.byteLength);
  data.set(buf);
  await acquire();
  try {
    return await runWorker({ kind, data, maxChars });
  } finally {
    release();
  }
}

/**
 * 把 md、txt 解码成 UTF-8 文字。不是 UTF-8 的按 GB18030 解（Windows 上记事本存的中文常见），
 * 含 NUL 的当作二进制文件拒绝。
 */
export function decodeTextFile(buf: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      text = new TextDecoder("gb18030", { fatal: true }).decode(buf);
    } catch {
      throw new ExtractError("不是文本文件");
    }
  }
  if (text.includes("\0")) throw new ExtractError("不是文本文件");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
