import type { Kv } from "../kv.ts";

// Failed login attempts are counted for each account and for each IP
// address. After `free` failures, each further failure doubles the wait
// before the next attempt, up to 15 minutes. Counts expire a day after the
// last failure, so an account is never locked for good.

const MAX_WAIT_MS = 15 * 60 * 1000;
const COUNT_TTL_SECONDS = 24 * 60 * 60;

interface Entry {
  failures: number;
  lastFailureAt: number;
}

export interface LimitKey {
  key: string;
  /** Failures allowed before waits start. */
  free: number;
}

export class RateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("Too many failed attempts. Wait and try again.");
  }
}

export class RateLimiter {
  constructor(
    private readonly kv: Kv,
    private readonly now: () => number = Date.now,
  ) {}

  /** For an account: `account:<lowercase username>`, the same whether or not it exists. */
  static account(name: string): LimitKey {
    return { key: `hd:rl:account:${name.toLowerCase()}`, free: 5 };
  }

  static ip(ip: string): LimitKey {
    return { key: `hd:rl:ip:${ip}`, free: 20 };
  }

  /** Throws RateLimitedError if any key must still wait. */
  async check(keys: LimitKey[]): Promise<void> {
    let wait = 0;
    for (const limit of keys) {
      const entry = await this.read(limit.key);
      if (!entry || entry.failures <= limit.free) continue;
      const until =
        entry.lastFailureAt +
        Math.min(MAX_WAIT_MS, 1000 * 2 ** (entry.failures - limit.free - 1));
      wait = Math.max(wait, until - this.now());
    }
    if (wait > 0) throw new RateLimitedError(Math.ceil(wait / 1000));
  }

  async fail(keys: LimitKey[]): Promise<void> {
    for (const limit of keys) {
      const entry = (await this.read(limit.key)) ?? {
        failures: 0,
        lastFailureAt: 0,
      };
      entry.failures += 1;
      entry.lastFailureAt = this.now();
      await this.kv.set(limit.key, JSON.stringify(entry), COUNT_TTL_SECONDS);
    }
  }

  async clear(limit: LimitKey): Promise<void> {
    await this.kv.del(limit.key);
  }

  private async read(key: string): Promise<Entry | undefined> {
    const text = await this.kv.get(key);
    return text ? (JSON.parse(text) as Entry) : undefined;
  }
}
