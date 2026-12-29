import fs from "node:fs";
import path from "node:path";

// 销售自己的模型 Key（ADR D14）。按 Key 组存放在 data/users/<id>/agent/auth.json，
// 格式是我们自己定的，不用 Pi 的 auth.json，避免 Pi 把 "!命令" 或 "$变量" 当成要执行或展开的值。

interface StoredKey {
  key: string;
  updatedAt: number;
}

interface AuthFile {
  version: 1;
  keys: Record<string, StoredKey>;
}

export class InvalidApiKey extends Error {}

/** 只接受字面量 Key：不能以 ! 开头，不能含 $、空白或控制字符。 */
export function normalizeApiKey(value: unknown): string {
  if (typeof value !== "string") throw new InvalidApiKey("Key 必须是字符串");
  const key = value.trim();
  if (key.length < 8 || key.length > 512) throw new InvalidApiKey("Key 长度不对");
  if (key.startsWith("!") || key.includes("$")) throw new InvalidApiKey("Key 不能以 ! 开头，也不能包含 $");
  if (/[\s\u0000-\u001f\u007f]/.test(key)) throw new InvalidApiKey("Key 不能包含空白或控制字符");
  return key;
}

export function keyTail(key: string): string {
  return key.slice(-4);
}

export class KeyStore {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  private read(): AuthFile {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<AuthFile>;
      if (data && data.version === 1 && data.keys && typeof data.keys === "object") return data as AuthFile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return { version: 1, keys: {} };
  }

  private write(data: AuthFile): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    // 先写临时文件再改名，写一半时进程退出也不会留下坏文件。
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temp, this.file);
    fs.chmodSync(this.file, 0o600);
  }

  get(groupId: string): string | undefined {
    return this.read().keys[groupId]?.key;
  }

  all(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [groupId, stored] of Object.entries(this.read().keys)) result[groupId] = stored.key;
    return result;
  }

  /** 只给前端和管理员看的信息：有没有、末四位、更新时间。 */
  summary(groupId: string): { configured: boolean; last4?: string; updatedAt?: number } {
    const stored = this.read().keys[groupId];
    return stored ? { configured: true, last4: keyTail(stored.key), updatedAt: stored.updatedAt } : { configured: false };
  }

  set(groupId: string, key: string): void {
    const data = this.read();
    data.keys[groupId] = { key: normalizeApiKey(key), updatedAt: Date.now() };
    this.write(data);
  }

  delete(groupId: string): void {
    const data = this.read();
    if (!data.keys[groupId]) return;
    delete data.keys[groupId];
    this.write(data);
  }
}
