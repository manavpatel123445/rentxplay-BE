/** Rate limiter behaviour, on a tiny app (no database), plus the app-wide limits. */
import { beforeEach, describe, expect, test } from "@jest/globals";
import express from "express";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../app.ts";
import { errorHandler } from "./errors.ts";
import RedisMock from "ioredis-mock";
import { type LimitStore, MemoryStore, RedisStore } from "../lib/limit-store.ts";
import { rateLimit, resetRateLimits } from "./rate-limit.ts";

const errorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** GET /?status=401 answers with that status; `who` picks the bucket (empty = no key). */
function appWith(count: "all" | "failures", store?: LimitStore) {
  const app = express();
  app.get(
    "/",
    rateLimit({
      name: `test:${count}`,
      limit: 3,
      windowMs: 60_000,
      key: (req) => (typeof req.query["who"] === "string" && req.query["who"]) || null,
      count,
      ...(store && { store }),
    }),
    async (req, res) => {
      // A slow handler, like bcrypt, so parallel requests overlap.
      await new Promise((resolve) => setTimeout(resolve, 20));
      res.status(Number(req.query["status"] ?? 200)).end();
    },
  );
  app.use(errorHandler);
  return app;
}

beforeEach(() => {
  resetRateLimits();
});

describe("rateLimit", () => {
  test("counts every request and answers 429 RATE_LIMITED with Retry-After past the limit", async () => {
    const app = appWith("all");
    for (let i = 0; i < 3; i++) expect((await request(app).get("/").query({ who: "a" })).status).toBe(200);

    const over = await request(app).get("/").query({ who: "a" });
    expect(over.status).toBe(429);
    expect(errorBody.parse(over.body).error.code).toBe("RATE_LIMITED");
    expect(Number(over.get("Retry-After"))).toBeGreaterThan(0);

    // Another key has its own bucket.
    expect((await request(app).get("/").query({ who: "b" })).status).toBe(200);
  });

  test("count: failures ignores successful requests", async () => {
    const app = appWith("failures");
    for (let i = 0; i < 10; i++) expect((await request(app).get("/").query({ who: "a" })).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await request(app).get("/").query({ who: "a", status: 401 })).status).toBe(401);

    // Three failures used the limit: even a request that would succeed is refused now.
    expect((await request(app).get("/").query({ who: "a" })).status).toBe(429);
  });

  test("count: failures can't be bypassed by sending many requests at once", async () => {
    const app = appWith("failures");
    const burst = await Promise.all(Array.from({ length: 20 }, () => request(app).get("/").query({ who: "a", status: 401 })));
    const statuses = burst.map((res) => res.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(3);
    expect(statuses.filter((status) => status === 429)).toHaveLength(17);
  });

  test("count: failures hands slots back for successes and for refused requests", async () => {
    const app = appWith("failures");
    for (let i = 0; i < 10; i++) expect((await request(app).get("/").query({ who: "a" })).status).toBe(200);
    await request(app).get("/").query({ who: "a", status: 401 });
    // 10 successes and 1 failure: two failures still allowed.
    expect((await request(app).get("/").query({ who: "a", status: 401 })).status).toBe(401);
    expect((await request(app).get("/").query({ who: "a", status: 401 })).status).toBe(401);
    expect((await request(app).get("/").query({ who: "a" })).status).toBe(429);
  });

  test("a null key skips the limit", async () => {
    const app = appWith("all");
    for (let i = 0; i < 10; i++) expect((await request(app).get("/")).status).toBe(200);
  });
});

describe("when the store is down (Redis unreachable)", () => {
  /** A store whose every call fails, like Redis during an outage. */
  const brokenStore: LimitStore = {
    reserve: () => Promise.reject(new Error("connect ECONNREFUSED")),
    release: () => Promise.reject(new Error("connect ECONNREFUSED")),
  };

  test("requests still go through, and the limit still holds, counted in this instance's memory", async () => {
    const app = appWith("all", brokenStore);
    for (let i = 0; i < 3; i++) expect((await request(app).get("/").query({ who: "a" })).status).toBe(200);
    expect((await request(app).get("/").query({ who: "a" })).status).toBe(429);
  });

  test("count: failures still stops guessing and still hands back slots for successes", async () => {
    const app = appWith("failures", brokenStore);
    for (let i = 0; i < 5; i++) expect((await request(app).get("/").query({ who: "a" })).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await request(app).get("/").query({ who: "a", status: 401 })).status).toBe(401);
    expect((await request(app).get("/").query({ who: "a" })).status).toBe(429);
  });
});

describe("shared Redis store (several API instances)", () => {
  // One in-process Redis (Lua included) shared by two separate apps, like two servers behind a load balancer.
  const newRedis = () => new RedisMock({ host: `test-${Math.random()}` });

  test("instances share one count: 3 allowed in total, not 3 each", async () => {
    const redis = newRedis();
    const a = appWith("all", new RedisStore(redis));
    const b = appWith("all", new RedisStore(redis));
    expect((await request(a).get("/").query({ who: "x" })).status).toBe(200);
    expect((await request(b).get("/").query({ who: "x" })).status).toBe(200);
    expect((await request(a).get("/").query({ who: "x" })).status).toBe(200);
    const over = await request(b).get("/").query({ who: "x" });
    expect(over.status).toBe(429);
    expect(Number(over.get("Retry-After"))).toBeGreaterThan(55);
  });

  test("memory stores don't share, which is why several instances need Redis", async () => {
    const a = appWith("all", new MemoryStore());
    const b = appWith("all", new MemoryStore());
    for (let i = 0; i < 3; i++) expect((await request(a).get("/").query({ who: "x" })).status).toBe(200);
    expect((await request(b).get("/").query({ who: "x" })).status).toBe(200);
  });

  test("failures only: parallel bursts across instances still stop at the limit, successes hand slots back", async () => {
    const redis = newRedis();
    const a = appWith("failures", new RedisStore(redis));
    const b = appWith("failures", new RedisStore(redis));
    const burst = await Promise.all(
      Array.from({ length: 20 }, (_, i) => request(i % 2 === 0 ? a : b).get("/").query({ who: "y", status: 401 })),
    );
    expect(burst.filter((res) => res.status === 401)).toHaveLength(3);

    const other = appWith("failures", new RedisStore(redis));
    for (let i = 0; i < 10; i++) expect((await request(other).get("/").query({ who: "z" })).status).toBe(200);
    expect((await request(other).get("/").query({ who: "z", status: 401 })).status).toBe(401);
  });

  test("keys expire with their window", async () => {
    const redis = newRedis();
    const store = new RedisStore(redis);
    const { resetAt } = await store.reserve("k", 60_000);
    expect(resetAt - Date.now()).toBeGreaterThan(59_000);
    expect(await redis.pttl("rl:k")).toBeGreaterThan(59_000);
  });

});

describe("app-wide limits", () => {
  const app = createApp();

  test("every /api/v1 route allows 600 requests per minute per IP", async () => {
    for (let i = 0; i < 600; i++) expect((await request(app).get("/api/v1")).status).toBe(200);
    const over = await request(app).get("/api/v1/categories");
    expect(over.status).toBe(429);
  }, 30_000);

  test("/health is never limited, so load balancers keep working", async () => {
    for (let i = 0; i < 400; i++) expect((await request(app).get("/health")).status).toBe(200);
  }, 30_000);
});
