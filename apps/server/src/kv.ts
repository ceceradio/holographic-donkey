import { RedisClient } from "bun";

/**
 * The Redis commands the server uses: the job queue and login rate limits.
 * Production uses Redis; tests use `MemoryKv`, which behaves the same.
 */
export interface Kv {
  get(key: string): Promise<string | null>;
  /** Sets `key`, expiring after `ttlSeconds` when given. */
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
  hset(key: string, field: string, value: string): Promise<void>;
  hdel(key: string, field: string): Promise<void>;
  hgetall(key: string): Promise<Record<string, string>>;
}

export function connectRedis(url: string): Kv & { close(): void } {
  const redis = new RedisClient(url);
  return {
    get: (key) => redis.get(key),
    set: async (key, value, ttlSeconds) => {
      if (ttlSeconds) await redis.set(key, value, "EX", Math.ceil(ttlSeconds));
      else await redis.set(key, value);
    },
    del: async (key) => {
      await redis.del(key);
    },
    hset: async (key, field, value) => {
      await redis.hset(key, { [field]: value });
    },
    hdel: async (key, field) => {
      await redis.hdel(key, field);
    },
    hgetall: (key) => redis.hgetall(key),
    close: () => redis.close(),
  };
}

export class MemoryKv implements Kv {
  private readonly values = new Map<
    string,
    { value: string; until?: number }
  >();
  private readonly hashes = new Map<string, Map<string, string>>();
  /** Tests move time forward with this. */
  now = () => Date.now();

  async get(key: string): Promise<string | null> {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.until !== undefined && entry.until <= this.now()) {
      this.values.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    this.values.set(key, {
      value,
      until: ttlSeconds ? this.now() + ttlSeconds * 1000 : undefined,
    });
  }

  async del(key: string): Promise<void> {
    this.values.delete(key);
    this.hashes.delete(key);
  }

  async hset(key: string, field: string, value: string): Promise<void> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    this.hashes.set(key, hash);
    hash.set(field, value);
  }

  async hdel(key: string, field: string): Promise<void> {
    this.hashes.get(key)?.delete(field);
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }
}
