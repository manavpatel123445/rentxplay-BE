import type { Redis } from "ioredis";
import { z } from "zod";

/**
 * Where rate-limit counters live. Memory works for one API instance; Redis makes every instance
 * share one count and keeps counts across restarts and deploys.
 */
export interface LimitStore {
  /** Adds one to the key's count in its current window (starting a window if needed), atomically. */
  reserve(key: string, windowMs: number): Promise<{ count: number; resetAt: number }>;
  /** Takes one back from the key's count, never below 0. */
  release(key: string): Promise<void>;
}

type Bucket = { count: number; resetAt: number };

/** Counters in this process's memory. Each instance keeps its own; a restart clears them. */
export class MemoryStore implements LimitStore {
  private readonly buckets = new Map<string, Bucket>();

  constructor() {
    // Expired buckets are dropped every 10 minutes so the map can't grow forever.
    setInterval(() => {
      const now = Date.now();
      for (const [key, bucket] of this.buckets) if (bucket.resetAt <= now) this.buckets.delete(key);
    }, 10 * 60_000).unref();
  }

  // No await inside: the count goes up synchronously, so parallel requests can't interleave.
  reserve(key: string, windowMs: number) {
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    return Promise.resolve({ count: bucket.count, resetAt: bucket.resetAt });
  }

  release(key: string) {
    const bucket = this.buckets.get(key);
    if (bucket && bucket.count > 0) bucket.count -= 1;
    return Promise.resolve();
  }

  clear() {
    this.buckets.clear();
  }
}

// Each script runs atomically inside Redis, so instances can't interleave between read and write.
const RESERVE = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}`;

const RELEASE = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count > 0 then redis.call('DECR', KEYS[1]) end
return 0`;

const reserveReply = z.tuple([z.number().int(), z.number().int()]);

/** Counters in Redis, shared by every API instance. Keys expire with their window. */
export class RedisStore implements LimitStore {
  private readonly redis: Pick<Redis, "eval">;
  private readonly prefix: string;

  constructor(redis: Pick<Redis, "eval">, prefix = "rl:") {
    this.redis = redis;
    this.prefix = prefix;
  }

  async reserve(key: string, windowMs: number) {
    const reply: unknown = await this.redis.eval(RESERVE, 1, this.prefix + key, String(windowMs));
    const [count, ttlMs] = reserveReply.parse(reply);
    return { count, resetAt: Date.now() + ttlMs };
  }

  async release(key: string) {
    await this.redis.eval(RELEASE, 1, this.prefix + key);
  }
}
