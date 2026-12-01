import type { Request, RequestHandler } from "express";
import { clientKey } from "../lib/client-ip.ts";
import { HttpError } from "../lib/http-error.ts";

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();

export type RateLimitOptions = {
  /** Unique per limiter; part of the bucket key. */
  name: string;
  limit: number;
  windowMs: number;
  /** What to count by (IP, email, user id). `null` skips the limit for this request. */
  key: (req: Request) => string | null;
  /**
   * "all" (default) counts every request. "failures" counts only responses with status 400+, so
   * people who log in correctly are never limited, even many behind one shared mobile IP.
   */
  count?: "all" | "failures";
};

function bucketFor(id: string, windowMs: number, now: number): Bucket {
  let bucket = buckets.get(id);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(id, bucket);
  }
  return bucket;
}

/**
 * Fixed-window rate limit kept in memory. Fine for one API instance; move to Redis
 * (planned in the HLD) before running several instances, or each keeps its own count.
 * Over the limit: 429 RATE_LIMITED with a Retry-After header (seconds).
 */
export function rateLimit(options: RateLimitOptions): RequestHandler {
  const countFailuresOnly = options.count === "failures";
  return (req, res, next) => {
    const key = options.key(req);
    if (key === null) {
      next();
      return;
    }
    const now = Date.now();
    const bucket = bucketFor(`${options.name}:${key}`, options.windowMs, now);

    // Every request takes a slot before the handler runs, so a burst of parallel requests can't
    // all slip past the check while the first ones are still running (a brute-force bypass).
    bucket.count += 1;
    if (countFailuresOnly) {
      // Successes, and requests this limiter refused, hand their slot back afterwards.
      res.on("finish", () => {
        const refund = res.statusCode < 400 || res.statusCode === 429;
        if (refund && bucket.count > 0) bucket.count -= 1;
      });
    }

    if (bucket.count > options.limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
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

/** The client's address as a rate-limit key (IPv6 grouped by /64). Needs `trust proxy` set right. */
export const ipKey = (req: Request) => clientKey(req.ip);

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

/**
 * Only invalid refresh tokens count: real ones can't be guessed, and counting every refresh
 * would log out people who share an IP. Stops floods of junk tokens.
 */
export const refreshLimit = rateLimit({ name: "auth:refresh", limit: 30, windowMs: 15 * MINUTE, key: ipKey, count: "failures" });

/** Tests only. */
export function resetRateLimits() {
  buckets.clear();
}

// Expired buckets are dropped every 10 minutes so the map can't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [id, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(id);
}, 10 * MINUTE).unref();
