// 只读的最小 zip 解包，给 xlsx（开白表）和 docx（销售上传的附件）用。
// 附件是外来文件，按"可能被做了手脚"处理：每次读都检查越界，限制条目数和解压后的大小（防 zip 炸弹），
// 不支持加密和 zip64（Office 文件用不到）。
import zlib from "node:zlib";

export class ZipError extends Error {}

export interface UnzipOptions {
  /** 只解压名字满足条件的条目，其余跳过（不解压也不计入大小）。 */
  only?: (name: string) => boolean;
  maxEntries?: number;
  /** 单个条目解压后的上限。 */
  maxEntryBytes?: number;
  /** 所有解压条目加起来的上限。 */
  maxTotalBytes?: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;

function findEndOfDirectory(buf: Buffer): number {
  const stop = Math.max(0, buf.length - EOCD_SIZE - MAX_COMMENT);
  for (let end = buf.length - EOCD_SIZE; end >= stop; end--) {
    if (buf.readUInt32LE(end) === EOCD_SIGNATURE) return end;
  }
  throw new ZipError("不是 zip 格式");
}

function inflate(data: Buffer, limit: number): Buffer {
  try {
    return zlib.inflateRawSync(data, { maxOutputLength: limit });
  } catch (error) {
    if (error instanceof RangeError || (error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") {
      throw new ZipError("解压后太大");
    }
    throw new ZipError("压缩数据损坏");
  }
}

/** 按条目名返回解压后的内容；目录条目不返回。 */
export function unzip(buf: Buffer, options: UnzipOptions = {}): Map<string, Buffer> {
  const maxEntries = options.maxEntries ?? 5000;
  const maxEntryBytes = options.maxEntryBytes ?? 64 * 1024 * 1024;
  let remaining = options.maxTotalBytes ?? 256 * 1024 * 1024;
  const fits = (start: number, length: number) => start >= 0 && length >= 0 && start + length <= buf.length;

  if (buf.length < EOCD_SIZE) throw new ZipError("不是 zip 格式");
  const end = findEndOfDirectory(buf);
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  if (count === 0xffff || p === 0xffffffff) throw new ZipError("不支持 zip64");
  if (count > maxEntries) throw new ZipError("条目太多");

  const entries = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    if (!fits(p, 46) || buf.readUInt32LE(p) !== CENTRAL_SIGNATURE) throw new ZipError("目录损坏");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLength = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    if (!fits(p + 46, nameLength)) throw new ZipError("目录损坏");
    const name = buf.toString("utf8", p + 46, p + 46 + nameLength);
    p += 46 + nameLength + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);

    if (name.endsWith("/") || (options.only && !options.only(name))) continue;
    if (flags & 0x1) throw new ZipError("不支持加密的压缩包");
    if (method !== 0 && method !== 8) throw new ZipError(`${name} 用了不支持的压缩方式`);
    const limit = Math.min(maxEntryBytes, remaining);
    if (size > limit) throw new ZipError("解压后太大");
    if (!fits(local, 30) || buf.readUInt32LE(local) !== LOCAL_SIGNATURE) throw new ZipError("文件头损坏");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (!fits(start, compressedSize)) throw new ZipError("压缩数据不完整");
    const data = buf.subarray(start, start + compressedSize);
    // 目录里写的大小不可信，解压时再按实际输出限一次。
    const content = method === 8 ? inflate(data, limit) : data;
    if (content.length > limit) throw new ZipError("解压后太大");
    remaining -= content.length;
    entries.set(name, content);
  }
  return entries;
}
