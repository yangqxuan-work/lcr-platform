import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Database } from "../db.ts";
import type { ChannelSecret } from "./types.ts";

// 绑定记录（数据库）和凭据（受控文件）分开存：
// 数据库里只有状态、时间和一个不可逆的账号标识；token 只在 0600 的文件里，目录 0700。

export type BindingState = "connected" | "failed";
export type FailureCode = "login_expired" | "network" | "start_failed";

export interface Binding {
  user_id: string;
  state: BindingState;
  /** 微信账号标识的哈希，只用来区分是不是同一个账号。 */
  account_hash: string;
  /** 固定接收微信消息的 LCR 会话。 */
  session_id: string | null;
  /** 显式开启的桌面镜像；默认关闭，目前没有实现，只保留开关位。 */
  mirror: number;
  last_error: FailureCode | null;
  connected_at: number;
  updated_at: number;
}

export function ensureSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wechat_bindings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      state TEXT NOT NULL,
      account_hash TEXT NOT NULL,
      session_id TEXT,
      mirror INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      connected_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

export function hashAccount(accountId: string): string {
  return createHash("sha256").update(`lcr-wechat:${accountId}`).digest("hex").slice(0, 16);
}

export function getBinding(db: Database, userId: string): Binding | null {
  return (db.prepare("SELECT * FROM wechat_bindings WHERE user_id = ?").get(userId) as unknown as Binding | undefined) ?? null;
}

export function saveBinding(db: Database, binding: Binding): void {
  db.prepare(
    `INSERT INTO wechat_bindings (user_id, state, account_hash, session_id, mirror, last_error, connected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET state = excluded.state, account_hash = excluded.account_hash,
       session_id = excluded.session_id, mirror = excluded.mirror, last_error = excluded.last_error,
       connected_at = excluded.connected_at, updated_at = excluded.updated_at`,
  ).run(binding.user_id, binding.state, binding.account_hash, binding.session_id, binding.mirror, binding.last_error, binding.connected_at, binding.updated_at);
}

export function deleteBinding(db: Database, userId: string): void {
  db.prepare("DELETE FROM wechat_bindings WHERE user_id = ?").run(userId);
}

/** 同一个微信账号只能绑给一个 LCR 用户，否则一条微信消息会进到两个人的会话。 */
export function accountBoundElsewhere(db: Database, accountHash: string, userId: string): boolean {
  return db.prepare("SELECT 1 FROM wechat_bindings WHERE account_hash = ? AND user_id <> ?").get(accountHash, userId) !== undefined;
}

export function listConnected(db: Database): Binding[] {
  return db.prepare("SELECT * FROM wechat_bindings WHERE state = 'connected'").all() as unknown as Binding[];
}

interface StoredSecret {
  secret: ChannelSecret;
  peerId: string;
}

/** 凭据放在服务级目录里，不在用户的工作区，智能体的文件工具读不到。 */
export class SecretStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private file(userId: string): string {
    return path.join(this.dir, `${createHash("sha256").update(userId).digest("hex").slice(0, 32)}.json`);
  }

  save(userId: string, value: StoredSecret): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.dir, 0o700);
    const target = this.file(userId);
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, target);
  }

  load(userId: string): StoredSecret | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file(userId), "utf8")) as StoredSecret;
      return parsed && typeof parsed.peerId === "string" && parsed.secret ? parsed : null;
    } catch {
      return null;
    }
  }

  delete(userId: string): void {
    fs.rmSync(this.file(userId), { force: true });
  }
}
