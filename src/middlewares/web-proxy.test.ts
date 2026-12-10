/** The website server vouching for its visitors' IPs (X-Client-IP + X-Web-Proxy-Key). */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../app.ts";
import { prisma } from "../lib/db.ts";
import { settleBackground } from "../lib/background.ts";
import { resetRateLimits } from "./rate-limit.ts";
import { configureWebProxyForTests } from "./web-proxy.ts";
import { signUpAndConfirm } from "../test-support/signup.ts";

const app = createApp();
const SECRET = "test-web-proxy-secret-0123456789-abcdefghij";
const newEmail = () => `test-proxy-${randomUUID().slice(0, 8)}@rentxplay.test`;

beforeAll(() => {
  configureWebProxyForTests(SECRET);
});
beforeEach(() => {
  resetRateLimits();
});
afterAll(async () => {
  // Sign-ups send their email after responding; let that finish first.
  await settleBackground();
  configureWebProxyForTests(undefined);
  await prisma.user.deleteMany({ where: { email: { startsWith: "test-proxy-", endsWith: "@rentxplay.test" } } });
  await prisma.pendingSignup.deleteMany({ where: { email: { startsWith: "test-proxy-", endsWith: "@rentxplay.test" } } });
  await prisma.$disconnect();
});

const signUpVia = (headers: Record<string, string>) =>
  request(app).post("/api/v1/auth/signup").set(headers).send({ email: newEmail(), password: "rentit2026", client: "mobile" });

describe("web proxy", () => {
  test("with the right key, each visitor IP gets its own rate limit", async () => {
    // Sign-up allows 5 per IP per 15 minutes; 6 visitors through one website server all get in.
    for (let i = 1; i <= 6; i++) {
      expect((await signUpVia({ "X-Web-Proxy-Key": SECRET, "X-Client-IP": `203.0.113.${i}` })).status).toBe(202);
    }
    // The same visitor a 6th time is limited, as on a direct connection.
    for (let i = 0; i < 4; i++) await signUpVia({ "X-Web-Proxy-Key": SECRET, "X-Client-IP": "203.0.113.1" });
    expect((await signUpVia({ "X-Web-Proxy-Key": SECRET, "X-Client-IP": "203.0.113.1" })).status).toBe(429);
  });

  test("without the right key, X-Client-IP is ignored (can't be used to dodge limits)", async () => {
    const statuses = [];
    for (let i = 1; i <= 6; i++) {
      statuses.push((await signUpVia({ "X-Web-Proxy-Key": "wrong-key", "X-Client-IP": `198.51.100.${i}` })).status);
    }
    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
  });

  test("an invalid X-Client-IP is ignored even with the key", async () => {
    const res = await signUpVia({ "X-Web-Proxy-Key": SECRET, "X-Client-IP": "not-an-ip" });
    expect(res.status).toBe(202);
  });

  test("the session records the visitor's IP, not the website server's", async () => {
    const headers = { "X-Web-Proxy-Key": SECRET, "X-Client-IP": "203.0.113.77" };
    const res = await signUpAndConfirm(app, { email: newEmail(), password: "rentit2026", client: "mobile" }, headers);
    const { user } = z.object({ user: z.object({ id: z.uuid() }) }).parse(res.body);
    const row = await prisma.refreshToken.findFirst({ where: { userId: user.id }, select: { ip: true } });
    expect(row?.ip).toBe("203.0.113.77");
  });
});
