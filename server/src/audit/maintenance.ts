// 对话审计的总入口（批 E）：负责给每个会话建 recorder、启动时和每 24 小时清一次过期正文。
// 正文文件在 <systemDir>/audit 下，而系统目录 <systemDir> 在用户目录 usersDir 之外——
// 模型的文件工具（PathGuard 只放行技能目录和工作目录）永远读不到这里，见报告。

import fs from "node:fs";
import path from "node:path";
import type { Database } from "../db.ts";
import { CHAT_AUDIT_BODY_RETENTION_DAYS, ChatAuditRecorder, type ChatAuditLogger } from "./recorder.ts";
import { getAuditPurgeAt, purgeAuditSessionBodies, setAuditPurgeAt } from "./store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface ChatAuditStoreOptions {
  db: Database;
  /** <systemDir>/audit。 */
  auditDir: string;
  logger?: ChatAuditLogger;
  now?: () => Date;
  flushIntervalMs?: number;
}

export interface ChatAuditRecorderInput {
  userId: string;
  sessionId: string;
  /** 相对路径解析基准（用户工作目录）。 */
  workspaceDir: string;
  intakeDir: string;
  /** 技能/案例/话术等只读静态目录（读取结果只留元数据）。 */
  staticDirs: string[];
  /** 覆盖 store 的时钟（测试用）。 */
  now?: () => Date;
}

export class ChatAuditStore {
  private readonly options: ChatAuditStoreOptions;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ChatAuditStoreOptions) {
    this.options = options;
  }

  createRecorder(input: ChatAuditRecorderInput): ChatAuditRecorder {
    return new ChatAuditRecorder({
      db: this.options.db,
      auditDir: this.options.auditDir,
      logger: this.options.logger,
      now: input.now ?? this.options.now,
      flushIntervalMs: this.options.flushIntervalMs,
      userId: input.userId,
      sessionId: input.sessionId,
      cwd: input.workspaceDir,
      intakeDirs: [input.intakeDir],
      staticRoots: input.staticDirs,
    });
  }

  /** 启动时清一次，之后每 24 小时清一次（unref，不阻塞退出）。 */
  startMaintenance(): void {
    if (this.maintenanceTimer) return;
    void this.purgeOld();
    this.maintenanceTimer = setInterval(() => {
      void this.purgeOld();
    }, MAINTENANCE_INTERVAL_MS);
    this.maintenanceTimer.unref?.();
  }

  stopMaintenance(): void {
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = null;
  }

  get lastPurgeAt(): number | null {
    return getAuditPurgeAt(this.options.db);
  }

  /** 删除超过保留期的正文文件，并把对应会话行的 body_available 置 0；元数据与聚合保留。返回删除的文件数。 */
  async purgeOld(): Promise<number> {
    const { db, auditDir, logger } = this.options;
    const now = this.options.now?.() ?? new Date();
    const cutoff = now.getTime() - CHAT_AUDIT_BODY_RETENTION_DAYS * DAY_MS;
    const cutoffDay = new Date(cutoff);
    const cutoffMonth = cutoffDay.getFullYear() * 12 + cutoffDay.getMonth();
    let removed = 0;
    const purged: string[] = [];
    try {
      const months = await fs.promises.readdir(auditDir).catch(() => []);
      for (const month of months) {
        if (!/^\d{4}-\d{2}$/.test(month)) continue;
        const [year, monthNum] = month.split("-").map(Number);
        const monthIndex = year * 12 + (monthNum - 1);
        const dir = path.join(auditDir, month);
        const names = await fs.promises.readdir(dir).catch(() => []);
        for (const name of names) {
          if (!name.endsWith(".jsonl.gz")) continue;
          const file = path.join(dir, name);
          // 先按月目录粗判，再按文件 mtime 精判（防止旧目录里残留的新文件被误删）。
          const mtime = await fs.promises.stat(file).then((stat) => stat.mtimeMs).catch(() => -1);
          if (monthIndex >= cutoffMonth && (mtime < 0 || mtime >= cutoff)) continue;
          await fs.promises.rm(file, { force: true });
          removed += 1;
          purged.push(name.slice(0, -".jsonl.gz".length));
        }
      }
      if (purged.length > 0) {
        purgeAuditSessionBodies(db, purged);
        logger?.warn?.(`对话审计：清理了 ${removed} 个过期正文文件（保留 ${CHAT_AUDIT_BODY_RETENTION_DAYS} 天）`);
      }
      setAuditPurgeAt(db, now.getTime());
      return removed;
    } catch (error) {
      logger?.error(`对话审计清理失败：${error instanceof Error ? error.message : String(error)}`);
      return removed;
    }
  }
}