import type { Request, RequestHandler } from "express";
import { clientKey } from "../lib/client-ip.ts";
import { HttpError } from "../lib/http-error.ts";
import { type LimitStore, MemoryStore, RedisStore } from "../lib/limit-store.ts";
import { logRedisError, redis } from "../lib/redis.ts";
import { clientIpOf } from "./web-proxy.ts";

const memoryStore = new MemoryStore();
const sharedRedis = redis();
/**
 * Redis when REDIS_URL is set: every API instance shares one count, and deploys don't reset
 * lockouts. Otherwise memory, which is fine for a single instance.
 */
const defaultStore: LimitStore = sharedRedis ? new RedisStore(sharedRedis) : memoryStore;

export type RateLimitOptions = {
  /** Unique per limiter; part of the bucket key. */
  name: string;
  limit: number;
  windowMs: number;
  /** What to count by (IP, email, user id). `null` skips the limit for this request. */
  key: (req: Request) => string | null;
  /**
   * "all" (default) counts every request. "failures" counts only 4xx responses (not 429), so
   * people who log in correctly are never limited, even many behind one shared mobile IP.
   */
  count?: "all" | "failures";
  /** Tests only: defaults to Redis when configured, else memory. */
  store?: LimitStore;
  /** Tests only: where to count while `store` fails. Defaults to this process's memory. */
  fallbackStore?: LimitStore;
};

/**
 * Fixed-window rate limit. Over the limit: 429 RATE_LIMITED with a Retry-After header (seconds).
 * If the store is unreachable (Redis down) the error is logged and this instance counts in its own
 * memory until Redis answers again: the API stays up, and the limits (login guessing above all)
 * still hold, per instance, instead of switching off.
 */
export function rateLimit(options: RateLimitOptions): RequestHandler {
  const countFailuresOnly = options.count === "failures";
  const store = options.store ?? defaultStore;
  const fallbackStore = options.fallbackStore ?? memoryStore;
  return async (req, res, next) => {
    const key = options.key(req);
    if (key === null) {
      next();
      return;
    }
    const id = `${options.name}:${key}`;

    // Every request takes a slot before the handler runs, so a burst of parallel requests can't
    // all slip past the check while the first ones are still running (a brute-force bypass).
    let reserved: { count: number; resetAt: number };
    // The store that took the slot, so the slot goes back to the same one.
    let counter = store;
    try {
      reserved = await store.reserve(id, options.windowMs);
    } catch (error) {
      logRedisError(error);
      counter = fallbackStore;
      reserved = await fallbackStore.reserve(id, options.windowMs);
    }
    if (countFailuresOnly) {
      // Only client failures (4xx) keep their slot. Successes, server errors (a database outage is
      // not the client's fault) and requests refused with 429 hand it back afterwards.
      res.on("finish", () => {
        const failed = res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 429;
        if (!failed) counter.release(id).catch(logRedisError);
      });
    }

    if (reserved.count > options.limit) {
      const retryAfter = Math.max(1, Math.ceil((reserved.resetAt - Date.now()) / 1000));
      res.setHeader("Retry-After", String(retryAfter));
      next(new HttpError(429, "RATE_LIMITED", `Too many requests. Try again in ${waitText(retryAfter)}.`));
      return;
    }
    next();
  };
}

function waitText(seconds: number): string {
  if (seconds < 60) return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

const MINUTE = 60_000;

/** The client's address as a rate-limit key (IPv6 grouped by /56). Needs `trust proxy` set right. */
export const ipKey = (req: Request) => clientKey(clientIpOf(req));

/** The logged-in user when there is one, else the client's address. */
const callerKey = (req: Request) => (req.auth ? `user:${req.auth.userId}` : `ip:${ipKey(req)}`);

/**
 * Baseline for every /api/v1 route, per IP. High because many people can share one mobile-carrier
 * IP (common in India); it only stops floods. Logged-in users also get the per-user limit below.
 */
export const apiLimit = rateLimit({ name: "api:ip", limit: 600, windowMs: MINUTE, key: ipKey });

/** Per logged-in user, on every route that reads the access token (requireAuth, optionalAuth). */
export const userLimit = rateLimit({ name: "api:user", limit: 100, windowMs: MINUTE, key: (req) => req.auth?.userId ?? null });

/**
 * Search and quote run several queries each. Counted per user when logged in, else per IP, so
 * one heavy user can't use up a shared IP's allowance. Mount after optionalAuth.
 */
export const searchLimit = rateLimit({ name: "items:search", limit: 120, windowMs: MINUTE, key: callerKey });
export const quoteLimit = rateLimit({ name: "items:quote", limit: 60, windowMs: MINUTE, key: callerKey });

/** Tests only: clears the in-memory counters. */
export function resetRateLimits() {
  memoryStore.clear();
}
