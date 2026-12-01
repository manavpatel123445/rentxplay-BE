/** Rate limiter behaviour, on a tiny app (no database), plus the app-wide limits. */
import { beforeEach, describe, expect, test } from "@jest/globals";
import express from "express";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../app.ts";
import { errorHandler } from "./errors.ts";
import { rateLimit, resetRateLimits } from "./rate-limit.ts";

const errorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** GET /?status=401 answers with that status; `who` picks the bucket (empty = no key). */
function appWith(count: "all" | "failures") {
  const app = express();
  app.get(
    "/",
    rateLimit({ name: `test:${count}`, limit: 3, windowMs: 60_000, key: (req) => (typeof req.query["who"] === "string" && req.query["who"]) || null, count }),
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

describe("app-wide limits", () => {
  const app = createApp();

  test("every /api/v1 route allows 600 requests per minute per IP", async () => {
    for (let i = 0; i < 600; i++) expect((await request(app).get("/api/v1")).status).toBe(200);
    const over = await request(app).get("/api/v1/categories");
    expect(over.status).toBe(429);
  });

  test("/health is never limited, so load balancers keep working", async () => {
    for (let i = 0; i < 400; i++) expect((await request(app).get("/health")).status).toBe(200);
  });
});
