import { Redis } from "ioredis";
import { env } from "../config/env.ts";

let client: Redis | undefined;
let lastErrorLog = 0;

/** Logs Redis trouble at most once a minute; the client keeps reconnecting on its own. */
export function logRedisError(error: unknown) {
  const now = Date.now();
  if (now - lastErrorLog < 60_000) return;
  lastErrorLog = now;
  console.error("redis:", error instanceof Error ? error.message : error);
}

/**
 * The shared Redis client, or undefined when REDIS_URL isn't set (one instance, memory only).
 * Commands fail at once while disconnected instead of queueing, so a Redis outage can't stall
 * requests; callers decide what to do (rate limits let the request through and log).
 */
export function redis(): Redis | undefined {
  if (!env.redisUrl) return undefined;
  if (!client) {
    client = new Redis(env.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
    client.on("error", logRedisError);
  }
  return client;
}

export async function redisIsReachable(): Promise<boolean | null> {
  const active = redis();
  if (!active) return null;
  try {
    await Promise.race([
      active.ping(),
      new Promise<never>((_, reject) => {
        setTimeout(() => {
          reject(new Error("Redis ping timeout"));
        }, 2000);
      }),
    ]);
    return true;
  } catch (error) {
    logRedisError(error);
    return false;
  }
}

export async function closeRedis() {
  await client?.quit();
  client = undefined;
}
