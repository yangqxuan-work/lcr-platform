// 登录失败退避。按"邮箱"和"来源 IP"两个键各记一份，任一被锁就拒绝。
// 只存在内存里：重启会清零，对二三十人的内网服务够用。
//
// 与 pi-web 的 auth-throttle 不同：pi-web 只有一个操作者，用一个全局计数；
// 这里是多用户，全局计数会让一个人输错密码锁住所有人，所以按键分开。

export const BASE_DELAY_MS = 1_000;
export const MAX_DELAY_MS = 15 * 60_000;
/** 前几次失败不锁，避免手误就被挡。 */
export const FREE_FAILURES = 3;
/** 最后一次失败后多久清零，要大于最长锁定时间。 */
export const RESET_AFTER_MS = 30 * 60_000;

interface Entry {
  failures: number;
  lastFailureAt: number;
  blockedUntil: number;
}

export class LoginThrottle {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** 返回还要等多少毫秒，0 表示可以尝试。 */
  retryAfterMs(keys: string[]): number {
    const now = this.now();
    let wait = 0;
    for (const key of keys) {
      const entry = this.fresh(key, now);
      if (entry) wait = Math.max(wait, entry.blockedUntil - now);
    }
    return Math.max(0, wait);
  }

  recordFailure(keys: string[]): void {
    const now = this.now();
    for (const key of keys) {
      const entry = this.fresh(key, now) ?? { failures: 0, lastFailureAt: 0, blockedUntil: 0 };
      entry.failures += 1;
      entry.lastFailureAt = now;
      const over = entry.failures - FREE_FAILURES;
      if (over > 0) entry.blockedUntil = now + Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (over - 1));
      this.entries.set(key, entry);
    }
  }

  /** 成功登录只清该邮箱的计数，不清 IP 的，防止攻击者用自己的账号刷新计数。 */
  recordSuccess(emailKey: string): void {
    this.entries.delete(emailKey);
  }

  private fresh(key: string, now: number): Entry | undefined {
    const entry = this.entries.get(key);
    if (entry && now - entry.lastFailureAt >= RESET_AFTER_MS) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
}

export function retryAfterSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}
