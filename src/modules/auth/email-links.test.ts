/**
 * Email verification and forgotten passwords, end to end through the API and the database. Emails
 * land in the mailer's test outbox (Jest never sends real email).
 */
import { afterAll, beforeEach, describe, expect, test } from "@jest/globals";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../../app.ts";
import { env } from "../../config/env.ts";
import { settleBackground } from "../../lib/background.ts";
import { prisma } from "../../lib/db.ts";
import { testOutbox } from "../../lib/mailer.ts";
import { resetRateLimits } from "../../middlewares/rate-limit.ts";
import { signUpAndConfirm } from "../../test-support/signup.ts";
import { sendVerificationEmail } from "./auth.service.ts";

const app = createApp();
const PASSWORD = "rentit2026";
const NEW_PASSWORD = "newpass2026";
const newEmail = () => `test-links-${randomUUID().slice(0, 8)}@rentxplay.test`;

const session = z.object({ accessToken: z.string() });
const errorCode = (res: request.Response) => z.object({ error: z.object({ code: z.string() }) }).parse(res.body).error.code;

beforeEach(() => {
  resetRateLimits();
  testOutbox.length = 0;
});

afterAll(async () => {
  await settleBackground();
  await prisma.user.deleteMany({ where: { email: { startsWith: "test-links-" } } });
  await prisma.pendingSignup.deleteMany({ where: { email: { startsWith: "test-links-" } } });
  await prisma.$disconnect();
});

/**
 * An account whose email isn't verified, with a verification link emailed. Sign-ups are verified by
 * their own link now, so these are accounts from before email-first sign-up: made the new way, then
 * marked unverified and sent the link such accounts got.
 */
async function signUp(email = newEmail()) {
  const res = await signUpAndConfirm(app, { email, password: PASSWORD });
  expect(res.status).toBe(201);
  await sendVerificationEmail(await prisma.user.update({ where: { email }, data: { emailVerifiedAt: null } }));
  return { email, accessToken: session.parse(res.body).accessToken, cookie: (res.get("Set-Cookie") ?? [])[0]?.split(";")[0] ?? "" };
}

/** The emails sent to this address once background work is done, oldest first. */
async function emailsTo(address: string) {
  await settleBackground();
  return testOutbox.filter((email) => email.to === address);
}

/** The token from the link in the newest email to this address. */
async function linkToken(address: string, path: "/verify-email" | "/reset-password") {
  const email = (await emailsTo(address)).at(-1);
  const match = email?.text.match(new RegExp(`${env.email.webAppUrl}${path}\\?token=([A-Za-z0-9_-]{43})`));
  if (!match?.[1]) throw new Error(`no ${path} link emailed to ${address}`);
  return match[1];
}

const verify = (token: string) => request(app).post("/api/v1/auth/email/verify").send({ token });
const forgot = (email: string) => request(app).post("/api/v1/auth/password/forgot").send({ email });
const reset = (token: string, password = NEW_PASSWORD) => request(app).post("/api/v1/auth/password/reset").send({ token, password });
const me = (accessToken: string) => request(app).get("/api/v1/me").set("Authorization", `Bearer ${accessToken}`);
const logIn = (email: string, password: string) => request(app).post("/api/v1/auth/login").send({ email, password });
const tokenRow = (token: string) => prisma.emailToken.findUnique({ where: { tokenHash: createHash("sha256").update(token).digest("hex") } });

describe("email verification", () => {
  test("an unverified account's link verifies the email once", async () => {
    const { email, accessToken } = await signUp();
    const sent = (await emailsTo(email)).at(-1);
    expect(sent?.subject).toMatch(/confirm your email/i);
    expect(sent?.html).toContain("/verify-email?token=");

    const token = await linkToken(email, "/verify-email");
    // Only the hash is stored.
    expect(await prisma.emailToken.count({ where: { tokenHash: token } })).toBe(0);

    const res = await verify(token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ email, emailVerified: true });
    expect((await me(accessToken)).body).toMatchObject({ emailVerified: true });

    const again = await verify(token);
    expect(again.status).toBe(400);
    expect(errorCode(again)).toBe("INVALID_LINK");
  });

  test("an expired link is refused", async () => {
    const { email, accessToken } = await signUp();
    const token = await linkToken(email, "/verify-email");
    const row = await tokenRow(token);
    await prisma.emailToken.update({ where: { id: row?.id ?? "" }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(errorCode(await verify(token))).toBe("INVALID_LINK");
    expect((await me(accessToken)).body).toMatchObject({ emailVerified: false });
  });

  test("unknown and malformed tokens", async () => {
    expect(errorCode(await verify(randomBytes(32).toString("base64url")))).toBe("INVALID_LINK");
    const malformed = await verify("not-a-token");
    expect(malformed.status).toBe(400);
    expect(errorCode(malformed)).toBe("VALIDATION_FAILED");
  });

  test("a reset link can't be used to verify, nor a verification link to reset", async () => {
    const { email } = await signUp();
    const verifyToken = await linkToken(email, "/verify-email");
    expect(errorCode(await reset(verifyToken))).toBe("INVALID_LINK");
    await forgot(email);
    const resetToken = await linkToken(email, "/reset-password");
    expect(errorCode(await verify(resetToken))).toBe("INVALID_LINK");
  });

  test("resend: needs login, replaces the old link, refused once verified, limited to 3 per 15 minutes", async () => {
    const { email, accessToken } = await signUp();
    const first = await linkToken(email, "/verify-email");

    expect((await request(app).post("/api/v1/me/email/verification")).status).toBe(401);

    const resend = () => request(app).post("/api/v1/me/email/verification").set("Authorization", `Bearer ${accessToken}`);
    expect((await resend()).status).toBe(202);
    const second = await linkToken(email, "/verify-email");
    expect(second).not.toBe(first);
    expect(errorCode(await verify(first))).toBe("INVALID_LINK");

    expect((await resend()).status).toBe(202);
    expect((await resend()).status).toBe(202);
    expect((await resend()).status).toBe(429);

    resetRateLimits();
    expect((await verify(await linkToken(email, "/verify-email"))).status).toBe(200);
    const done = await resend();
    expect(done.status).toBe(409);
    expect(errorCode(done)).toBe("EMAIL_ALREADY_VERIFIED");
  });

  test("parallel resends keep at most one active verification token", async () => {
    const { email, accessToken } = await signUp();
    await settleBackground();
    testOutbox.length = 0;

    const resend = () => request(app).post("/api/v1/me/email/verification").set("Authorization", `Bearer ${accessToken}`);
    const [a, b] = await Promise.all([resend(), resend()]);
    expect([a.status, b.status]).toEqual([202, 202]);

    const user = await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    expect(await prisma.emailToken.count({ where: { userId: user.id, purpose: "verify_email" } })).toBe(1);

    // Exactly one of the two emailed links survived; the loser was deleted before the winner committed.
    const tokens = await Promise.all(
      testOutbox.map((msg) => {
        const match = msg.text.match(new RegExp(`${env.email.webAppUrl}/verify-email\\?token=([A-Za-z0-9_-]{43})`));
        return verify(match?.[1] ?? "");
      }),
    );
    expect(tokens.map((r) => r.status).sort()).toEqual([200, 400]);
  });
});

describe("forgotten password", () => {
  test("202 with no body for unknown emails, and nothing is sent", async () => {
    const email = newEmail();
    const res = await forgot(email);
    expect(res.status).toBe(202);
    expect(res.text).toBe("");
    expect(await emailsTo(email)).toHaveLength(0);
  });

  test("a reset disconnects Google: whoever once owned the address at Google loses that way in", async () => {
    const { email } = await signUp();
    await prisma.user.update({ where: { email }, data: { googleSub: `google-${randomUUID()}` } });
    await forgot(email);
    expect((await reset(await linkToken(email, "/reset-password"))).status).toBe(204);
    expect(await prisma.user.findUniqueOrThrow({ where: { email }, select: { googleSub: true } })).toEqual({ googleSub: null });
  });

  test("full reset: new password works, old one doesn't, every session ends, email verified, notice sent", async () => {
    const { email, accessToken, cookie } = await signUp();
    expect((await forgot(email.toUpperCase())).status).toBe(202);
    const token = await linkToken(email, "/reset-password");

    // A weak password is refused without using up the link.
    const weak = await reset(token, "short");
    expect(weak.status).toBe(400);
    expect(await tokenRow(token)).not.toBeNull();

    expect((await reset(token)).status).toBe(204);
    expect(await tokenRow(token)).toBeNull();

    expect((await logIn(email, PASSWORD)).status).toBe(401);
    const loggedIn = await logIn(email, NEW_PASSWORD);
    expect(loggedIn.status).toBe(200);
    expect(loggedIn.body).toMatchObject({ user: { emailVerified: true } });

    // Sessions from before the reset are over: access token and refresh cookie alike.
    expect((await me(accessToken)).status).toBe(401);
    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", cookie)).status).toBe(401);

    const sent = await emailsTo(email);
    expect(sent.at(-1)?.subject).toMatch(/password was changed/i);
    expect(sent.at(-1)?.text).not.toContain("token=");

    expect(errorCode(await reset(token, "another2026"))).toBe("INVALID_LINK");
  });

  test("only the newest link works", async () => {
    const { email } = await signUp();
    await forgot(email);
    const first = await linkToken(email, "/reset-password");
    await forgot(email);
    const second = await linkToken(email, "/reset-password");
    expect(errorCode(await reset(first))).toBe("INVALID_LINK");
    expect((await reset(second)).status).toBe(204);
  });

  test("an expired link is refused and the password stays", async () => {
    const { email } = await signUp();
    await forgot(email);
    const token = await linkToken(email, "/reset-password");
    await prisma.emailToken.updateMany({ where: { tokenHash: createHash("sha256").update(token).digest("hex") }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(errorCode(await reset(token))).toBe("INVALID_LINK");
    expect((await logIn(email, PASSWORD)).status).toBe(200);
  });

  test("a Google-only account gets a link to set a first password", async () => {
    const email = newEmail();
    await prisma.user.create({ data: { email, googleSub: `sub-${randomUUID()}`, emailVerifiedAt: new Date() } });
    await forgot(email);
    expect((await emailsTo(email)).at(-1)?.subject).toMatch(/set a password/i);
    expect((await reset(await linkToken(email, "/reset-password"))).status).toBe(204);
    expect((await logIn(email, NEW_PASSWORD)).status).toBe(200);
  });

  test("blocked and deleted accounts get nothing", async () => {
    const blocked = newEmail();
    const deleted = newEmail();
    await prisma.user.create({ data: { email: blocked, blockedAt: new Date() } });
    await prisma.user.create({ data: { email: deleted, deletedAt: new Date() } });
    await forgot(blocked);
    await forgot(deleted);
    expect(await emailsTo(blocked)).toHaveLength(0);
    expect(await emailsTo(deleted)).toHaveLength(0);
  });

  test("two resets racing with one link: exactly one wins", async () => {
    const { email } = await signUp();
    await forgot(email);
    const token = await linkToken(email, "/reset-password");
    const [a, b] = await Promise.all([reset(token, "racer1-2026"), reset(token, "racer2-2026")]);
    expect([a.status, b.status].sort()).toEqual([204, 400]);
  });

  test("5 requests per hour per address, so nobody can flood an inbox", async () => {
    const email = newEmail();
    for (let i = 0; i < 5; i++) expect((await forgot(email)).status).toBe(202);
    expect((await forgot(email)).status).toBe(429);
  });

  test("invalid email → 400 field error", async () => {
    const res = await forgot("not-an-email");
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe("VALIDATION_FAILED");
  });
});
