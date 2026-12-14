/**
 * Auth integration tests (Jest + Supertest): real HTTP requests through the Express app into the
 * database. Each run uses fresh random emails and deletes its users afterwards.
 */
import { afterAll, beforeEach, describe, expect, test } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../../app.ts";
import { prisma } from "../../lib/db.ts";
import { settleBackground } from "../../lib/background.ts";
import { resetRateLimits } from "../../middlewares/rate-limit.ts";
import { confirmSignup, emailsTo, finishSignupToken, signUpAndConfirm } from "../../test-support/signup.ts";

const app = createApp();
const PASSWORD = "rentit2026";

// Response shapes. Parsing with these types the body (no `any`) and checks the API contract.
const userBody = z.strictObject({
  id: z.uuid(),
  email: z.string(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
  role: z.enum(["user", "admin"]),
  phoneVerified: z.boolean(),
  emailVerified: z.boolean(),
  googleConnected: z.boolean(),
});
const sessionBody = z.strictObject({ user: userBody, accessToken: z.string().min(20) });
const mobileSessionBody = sessionBody.extend({ refreshToken: z.string().min(20) });
const refreshBody = z.strictObject({ accessToken: z.string().min(20) });
const errorBody = z.strictObject({
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
    fields: z.strictObject({ email: z.string().optional(), password: z.string().optional() }).optional(),
  }),
});

const errorOf = (res: request.Response) => errorBody.parse(res.body).error;
const newEmail = () => `test-auth-${randomUUID().slice(0, 8)}@rentxplay.test`;

/** Only the first step: POST /auth/signup (202 and an email). */
function startSignUp(email = newEmail(), password = PASSWORD) {
  return request(app).post("/api/v1/auth/signup").send({ email, password });
}

/** The whole sign-up (the emailed link confirmed with the same password): 201 with the session. */
function signUp(email = newEmail(), password = PASSWORD) {
  return signUpAndConfirm(app, { email, password });
}

function logIn(email: string, password = PASSWORD) {
  return request(app).post("/api/v1/auth/login").send({ email, password });
}

/** The full rx_refresh Set-Cookie header, if the response set one. */
function refreshSetCookie(res: request.Response) {
  return (res.get("Set-Cookie") ?? []).find((c) => c.startsWith("rx_refresh="));
}

/** The rx_refresh cookie as "rx_refresh=<value>", ready to send back. */
function refreshCookie(res: request.Response): string {
  const cookie = refreshSetCookie(res)?.split(";")[0];
  if (!cookie) throw new Error("expected an rx_refresh cookie");
  return cookie;
}

/** Moves a refresh token's rotation 31 seconds into the past, beyond the parallel-refresh grace. */
async function ageRotation(cookie: string) {
  const token = decodeURIComponent(cookie.slice("rx_refresh=".length));
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await prisma.refreshToken.update({ where: { tokenHash }, data: { revokedAt: new Date(Date.now() - 31_000) } });
}

beforeEach(() => {
  resetRateLimits();
});

afterAll(async () => {
  // Sign-ups send their verification email after responding; let that finish first.
  await settleBackground();
  await prisma.user.deleteMany({ where: { email: { startsWith: "test-auth-", endsWith: "@rentxplay.test" } } });
  await prisma.pendingSignup.deleteMany({ where: { email: { startsWith: "test-auth-", endsWith: "@rentxplay.test" } } });
  await prisma.$disconnect();
});

describe("POST /api/v1/auth/signup", () => {
  test("202 with no body, and no account until the emailed link is used", async () => {
    const email = newEmail();
    const res = await startSignUp(email);
    expect(res.status).toBe(202);
    expect(res.text).toBe("");
    expect(refreshSetCookie(res)).toBeUndefined();

    const sent = await emailsTo(email);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toMatch(/finish signing up/i);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
    // Nobody can log in to it yet: an unconfirmed sign-up is not an account.
    expect((await logIn(email)).status).toBe(401);
  });

  test("a registered email gets the same 202; its owner is emailed and nothing changes", async () => {
    const email = newEmail();
    expect((await signUp(email)).status).toBe(201);
    const before = await prisma.user.findUniqueOrThrow({ where: { email } });

    const res = await startSignUp(email.toUpperCase(), "attacker-pass-1");
    expect(res.status).toBe(202);
    expect(res.text).toBe("");

    const sent = (await emailsTo(email)).at(-1);
    expect(sent?.subject).toMatch(/already have/i);
    expect(sent?.text).not.toContain("/finish-signup");
    expect(await prisma.pendingSignup.count({ where: { email } })).toBe(0);
    expect(await prisma.user.findUniqueOrThrow({ where: { email } })).toEqual(before);
    // The old password still works; the new one never does.
    expect((await logIn(email)).status).toBe(200);
    expect((await logIn(email, "attacker-pass-1")).status).toBe(401);
  });

  test("confirmed: 201 with { user, accessToken } and an httpOnly, Secure, SameSite=Lax refresh cookie", async () => {
    const email = newEmail();
    const res = await signUp(email);

    expect(res.status).toBe(201);
    const { user } = sessionBody.parse(res.body);
    // Using the emailed link proved the inbox, so the email is verified from the start.
    expect(user).toMatchObject({ email, name: null, phone: null, phoneVerified: false, emailVerified: true });

    const cookie = refreshSetCookie(res);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth/);

    const stored = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(stored.passwordHash).not.toBe(PASSWORD);
    expect(stored.passwordHash).toMatch(/^\$2[aby]\$/);
  });

  test("needs only email and password, trims and lower-cases the email", async () => {
    const email = newEmail();
    const res = await signUp(`  ${email.toUpperCase()}  `);
    expect(res.status).toBe(201);
    expect(sessionBody.parse(res.body).user.email).toBe(email);
  });

  test("confirming needs the password chosen at sign-up; 5 wrong ones end the link", async () => {
    const email = newEmail();
    await startSignUp(email);
    const token = await finishSignupToken(email);

    const wrong = await confirmSignup(app, { token, password: "not-mine-1" });
    expect(wrong.status).toBe(401);
    expect(errorOf(wrong)).toEqual({
      code: "INVALID_CREDENTIALS",
      message: "That isn't the password you chose when you signed up.",
      fields: { password: "That isn't the password you chose when you signed up." },
    });
    for (let i = 0; i < 4; i++) await confirmSignup(app, { token, password: "not-mine-1" });

    const right = await confirmSignup(app, { token, password: PASSWORD });
    expect([right.status, errorOf(right).code]).toEqual([400, "INVALID_LINK"]);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
  });

  test("parallel wrong passwords can't get more than 5 tries", async () => {
    const email = newEmail();
    await startSignUp(email);
    const token = await finishSignupToken(email);

    const burst = await Promise.all(Array.from({ length: 12 }, () => confirmSignup(app, { token, password: "not-mine-1" })));
    expect(burst.filter((res) => res.status === 401)).toHaveLength(5);
    expect(burst.filter((res) => res.status === 400)).toHaveLength(7);

    const right = await confirmSignup(app, { token, password: PASSWORD });
    expect([right.status, errorOf(right).code]).toEqual([400, "INVALID_LINK"]);
    expect(await prisma.user.count({ where: { email } })).toBe(0);
  });

  test("the link works once", async () => {
    const email = newEmail();
    await startSignUp(email);
    const token = await finishSignupToken(email);
    expect((await confirmSignup(app, { token, password: PASSWORD })).status).toBe(201);

    const again = await confirmSignup(app, { token, password: PASSWORD });
    expect([again.status, errorOf(again).code]).toEqual([400, "INVALID_LINK"]);
  });

  test("signing up again replaces the earlier link and password", async () => {
    const email = newEmail();
    await startSignUp(email, "first-pass-1");
    const first = await finishSignupToken(email);
    await startSignUp(email, "second-pass-2");
    const second = await finishSignupToken(email);

    const old = await confirmSignup(app, { token: first, password: "first-pass-1" });
    expect([old.status, errorOf(old).code]).toEqual([400, "INVALID_LINK"]);
    expect((await confirmSignup(app, { token: second, password: "first-pass-1" })).status).toBe(401);
    expect((await confirmSignup(app, { token: second, password: "second-pass-2" })).status).toBe(201);
  });

  test("an expired link doesn't work", async () => {
    const email = newEmail();
    await startSignUp(email);
    const token = await finishSignupToken(email);
    await prisma.pendingSignup.updateMany({ where: { email }, data: { expiresAt: new Date(Date.now() - 1000) } });

    const res = await confirmSignup(app, { token, password: PASSWORD });
    expect([res.status, errorOf(res).code]).toEqual([400, "INVALID_LINK"]);
  });

  test("a link whose address got an account meanwhile (Google) is used up, not a second account", async () => {
    const email = newEmail();
    await startSignUp(email);
    const token = await finishSignupToken(email);
    await prisma.user.create({ data: { email, emailVerifiedAt: new Date() } });

    const res = await confirmSignup(app, { token, password: PASSWORD });
    expect([res.status, errorOf(res).code]).toEqual([400, "INVALID_LINK"]);
    expect(await prisma.pendingSignup.count({ where: { email } })).toBe(0);
  });

  test("ignores mass-assignment fields like role, strikes, kycStatus, and blockedAt on signup", async () => {
    const email = newEmail();
    const res = await signUpAndConfirm(app, {
      email,
      password: PASSWORD,
      role: "admin",
      strikes: 99,
      kycStatus: "verified",
      emailVerifiedAt: new Date().toISOString(),
      blockedAt: new Date().toISOString(),
    });
    expect(res.status).toBe(201);
    expect(sessionBody.parse(res.body).user).toMatchObject({ role: "user", phoneVerified: false });
    const row = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(row).toMatchObject({ role: "user", strikes: 0, kycStatus: "none", blockedAt: null });
  });

  test.each([
    ["missing email", { password: PASSWORD }, "email", "Enter your email address."],
    ["empty email", { email: "  ", password: PASSWORD }, "email", "Enter your email address."],
    ["malformed email", { email: "kavya@example", password: PASSWORD }, "email", "Enter an email like name@example.com."],
    ["empty password", { email: "a@b.co", password: "" }, "password", "Enter a password."],
    ["short password", { email: "a@b.co", password: "abc123" }, "password", "Use at least 8 characters."],
    ["password over 72 bytes", { email: "a@b.co", password: `a1${"é".repeat(36)}` }, "password", "Use 72 characters or fewer."],
    ["password without a number", { email: "a@b.co", password: "onlyletters" }, "password", "Use at least one letter and one number."],
    ["password without a letter", { email: "a@b.co", password: "12345678" }, "password", "Use at least one letter and one number."],
  ] as const)("400 for %s", async (_case, body, field, message) => {
    const res = await request(app).post("/api/v1/auth/signup").send(body);
    expect(res.status).toBe(400);
    const error = errorOf(res);
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.fields?.[field]).toBe(message);
  });
});

describe("no duplicate accounts", () => {
  test("one address written differently (case, spaces, Unicode forms) is one account", async () => {
    const email = newEmail();
    expect((await signUp(email)).status).toBe(201);
    const fullwidth = email.replace("test", "ｔｅｓｔ"); // fullwidth letters, NFKC-equal to ASCII
    for (const variant of [email.toUpperCase(), `  ${email}  `, fullwidth]) {
      resetRateLimits();
      expect((await startSignUp(variant)).status).toBe(202);
      expect((await emailsTo(email)).at(-1)?.subject).toMatch(/already have/i);
    }
    expect(await prisma.pendingSignup.count({ where: { email } })).toBe(0);
    resetRateLimits();
    expect((await logIn(fullwidth)).status).toBe(200);
  });

  test("simultaneous sign-ups with one email leave one link, and it makes one account", async () => {
    const email = newEmail();
    const results = await Promise.all(Array.from({ length: 5 }, () => startSignUp(email)));
    expect(results.map((res) => res.status)).toEqual([202, 202, 202, 202, 202]);
    const token = await finishSignupToken(email);
    expect(await prisma.pendingSignup.count({ where: { email } })).toBe(1);

    const confirms = await Promise.all(Array.from({ length: 3 }, () => confirmSignup(app, { token, password: PASSWORD })));
    expect(confirms.map((res) => res.status).sort()).toEqual([201, 400, 400]);
    expect(await prisma.user.count({ where: { email } })).toBe(1);
  });
});

describe("POST /api/v1/auth/login", () => {
  test("200 with { user, accessToken } and the refresh cookie", async () => {
    const email = newEmail();
    await signUp(email);

    const res = await logIn(email);
    expect(res.status).toBe(200);
    expect(sessionBody.parse(res.body).user.email).toBe(email);
    expect(refreshSetCookie(res)).toBeDefined();
  });

  test("401 INVALID_CREDENTIALS for a wrong password", async () => {
    const email = newEmail();
    await signUp(email);

    const res = await logIn(email, "wrong-pass-1");
    expect(res.status).toBe(401);
    expect(errorOf(res)).toEqual({
      code: "INVALID_CREDENTIALS",
      message: "That email and password don't match.",
      fields: { password: "That email and password don't match." },
    });
  });

  test("a password over 72 bytes is refused before any check, in the wrong-password words", async () => {
    const email = newEmail();
    await signUp(email);

    // Longer than sign-up allows, so it can't be the password; no bcrypt check runs.
    const res = await logIn(email, PASSWORD + "x".repeat(80));
    expect(res.status).toBe(400);
    const error = errorOf(res);
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.fields?.["password"]).toBe("That email and password don't match.");
  });

  test("an unknown email gets exactly the same 401 as a wrong password", async () => {
    const email = newEmail();
    await signUp(email);

    const wrongPassword = await logIn(email, "wrong-pass-1");
    const unknownEmail = await logIn(newEmail(), "wrong-pass-1");
    expect(unknownEmail.status).toBe(401);
    expect(unknownEmail.body).toEqual(wrongPassword.body);
  });

  test("400 'Enter your password.' for an empty password (no strength rules at login)", async () => {
    const res = await logIn(newEmail(), "");
    expect(res.status).toBe(400);
    expect(errorOf(res).fields?.password).toBe("Enter your password.");
  });

  test("429 on the 6th attempt in 15 minutes for one email", async () => {
    const email = newEmail();
    for (let i = 0; i < 5; i++) expect((await logIn(email, "wrong-pass-1")).status).toBe(401);

    const sixth = await logIn(email);
    expect(sixth.status).toBe(429);
    expect(errorOf(sixth).code).toBe("RATE_LIMITED");
    expect(Number(sixth.get("Retry-After"))).toBeGreaterThan(0);
  });

  test("strangers' wrong passwords from other IPs don't lock the owner out", async () => {
    const email = newEmail();
    await signUp(email);
    resetRateLimits();
    const fromIp = (ip: string, password: string) =>
      request(createApp().set("trust proxy", true)).post("/api/v1/auth/login").set("X-Forwarded-For", ip).send({ email, password });
    for (let i = 0; i < 5; i++) expect((await fromIp(`198.51.100.${i + 1}`, "wrong-pass-1")).status).toBe(401);
    expect((await fromIp("203.0.113.9", PASSWORD)).status).toBe(200);
  });

  test("an email gets at most 30 wrong passwords in 15 minutes from all IPs together", async () => {
    const email = newEmail();
    await signUp(email);
    resetRateLimits();
    const fromIp = (ip: string) =>
      request(createApp().set("trust proxy", true)).post("/api/v1/auth/login").set("X-Forwarded-For", ip).send({ email, password: "wrong-pass-1" });
    for (let i = 0; i < 30; i++) expect((await fromIp(`198.51.100.${i + 1}`)).status).toBe(401);
    expect((await fromIp("203.0.113.9")).status).toBe(429);
  });

  test("a very long dotted email is refused at once (no regex backtracking)", async () => {
    const started = performance.now();
    const res = await request(app).post("/api/v1/auth/login").send({ email: `a@${".".repeat(100_000)}@`, password: "x" });
    expect(res.status).toBe(400);
    expect(errorOf(res).fields?.email).toBe("Use an email address of 254 characters or fewer.");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("429 after 50 failed attempts in 15 minutes from one IP, even with different emails", async () => {
    for (let i = 0; i < 50; i++) expect((await logIn(newEmail(), "wrong-pass-1")).status).toBe(401);
    expect((await logIn(newEmail(), "wrong-pass-1")).status).toBe(429);
  });

  test("a burst of parallel guesses can't get past the limit, even with the right password among them", async () => {
    const email = newEmail();
    await signUp(email);
    resetRateLimits();
    const passwords = Array.from({ length: 30 }, (_, i) => (i === 25 ? PASSWORD : `wrong-pass-${i}`));
    const statuses = (await Promise.all(passwords.map((password) => logIn(email, password)))).map((res) => res.status);
    expect(statuses.filter((status) => status === 401).length).toBeLessThanOrEqual(5);
    expect(statuses).not.toContain(200);
  });

  test("successful logins are not counted, so people sharing one IP can always log in", async () => {
    const email = newEmail();
    await signUp(email);
    for (let i = 0; i < 25; i++) expect((await logIn(email)).status).toBe(200);
  });

  test("sign-up counts every attempt: 429 on the 6th from one IP", async () => {
    for (let i = 0; i < 5; i++) expect((await startSignUp()).status).toBe(202);
    expect((await startSignUp()).status).toBe(429);
  });
});

describe("refresh tokens", () => {
  test("refresh rotates the cookie and returns a new access token", async () => {
    const first = refreshCookie(await signUp());

    const res = await request(app).post("/api/v1/auth/refresh").set("Cookie", first);
    expect(res.status).toBe(200);
    refreshBody.parse(res.body);
    expect(refreshCookie(res)).not.toBe(first);
  });

  test("reusing a revoked refresh token revokes the whole chain", async () => {
    const first = refreshCookie(await signUp());
    const second = refreshCookie(await request(app).post("/api/v1/auth/refresh").set("Cookie", first));
    await ageRotation(first);

    const reuse = await request(app).post("/api/v1/auth/refresh").set("Cookie", first);
    expect(reuse.status).toBe(401);
    expect(errorOf(reuse).code).toBe("INVALID_REFRESH_TOKEN");

    // The newer token in the chain is revoked too, so whoever stole the old one is locked out.
    const afterReuse = await request(app).post("/api/v1/auth/refresh").set("Cookie", second);
    expect(afterReuse.status).toBe(401);
  });

  test("two tabs refreshing with the same token at once both succeed (no logout everywhere)", async () => {
    const cookie = refreshCookie(await signUp());
    const [a, b] = await Promise.all([
      request(app).post("/api/v1/auth/refresh").set("Cookie", cookie),
      request(app).post("/api/v1/auth/refresh").set("Cookie", cookie),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    // Both new tokens work.
    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", refreshCookie(a))).status).toBe(200);
    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", refreshCookie(b))).status).toBe(200);
  });

  test("a replaced token gets one grace refresh only; a second reuse ends every session", async () => {
    const first = refreshCookie(await signUp());
    const second = refreshCookie(await request(app).post("/api/v1/auth/refresh").set("Cookie", first));

    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", first)).status).toBe(200);
    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", first)).status).toBe(401);
    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", second)).status).toBe(401);
  });

  test("reusing a revoked token after it expired still ends every session", async () => {
    const first = refreshCookie(await signUp());
    const second = refreshCookie(await request(app).post("/api/v1/auth/refresh").set("Cookie", first));
    await ageRotation(first);
    const tokenHash = createHash("sha256").update(first.slice("rx_refresh=".length)).digest("hex");
    await prisma.refreshToken.update({ where: { tokenHash }, data: { expiresAt: new Date(Date.now() - 1000) } });

    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", first)).status).toBe(401);
    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", second)).status).toBe(401);
  });

  test("a replaced token gets no grace after logout", async () => {
    const first = refreshCookie(await signUp());
    const second = refreshCookie(await request(app).post("/api/v1/auth/refresh").set("Cookie", first));
    expect((await request(app).post("/api/v1/auth/logout").set("Cookie", second)).status).toBe(204);
    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", first)).status).toBe(401);
  });

  test("an account keeps at most 10 signed-in devices; the oldest is signed out", async () => {
    const email = newEmail();
    const first = refreshCookie(await signUp(email));
    for (let i = 0; i < 10; i++) {
      resetRateLimits();
      expect((await logIn(email)).status).toBe(200);
    }
    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", first)).status).toBe(401);
  });

  test("logout revokes the refresh token and clears the cookie", async () => {
    const cookie = refreshCookie(await signUp());

    const out = await request(app).post("/api/v1/auth/logout").set("Cookie", cookie);
    expect(out.status).toBe(204);
    expect(refreshSetCookie(out)).toMatch(/^rx_refresh=;/);

    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", cookie)).status).toBe(401);
  });

  test("a refresh made with the cookie never returns the refresh token in the body, even if asked", async () => {
    const cookie = refreshCookie(await signUp());
    const res = await request(app).post("/api/v1/auth/refresh").set("Cookie", cookie).send({ client: "mobile" });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("refreshToken");
    expect(refreshSetCookie(res)).toBeDefined();
  });

  test("the Flutter app gets the refresh token in the body instead of a cookie", async () => {
    const signup = await signUpAndConfirm(app, { email: newEmail(), password: PASSWORD, client: "mobile" });
    expect(signup.status).toBe(201);
    const { refreshToken } = mobileSessionBody.parse(signup.body);
    expect(refreshSetCookie(signup)).toBeUndefined();

    const res = await request(app).post("/api/v1/auth/refresh").send({ refreshToken });
    expect(res.status).toBe(200);
    expect(mobileSessionBody.omit({ user: true }).parse(res.body).refreshToken).not.toBe(refreshToken);
  });
});

describe("POST /api/v1/auth/refresh limit", () => {
  test("calls with no token at all aren't counted, so they can't block real refreshes", async () => {
    for (let i = 0; i < 40; i++) expect((await request(app).post("/api/v1/auth/refresh")).status).toBe(401);
    const cookie = refreshCookie(await signUp());
    expect((await request(app).post("/api/v1/auth/refresh").set("Cookie", cookie)).status).toBe(200);
  });

  test("429 after 30 refreshes in 15 minutes from one IP", async () => {
    for (let i = 0; i < 30; i++) {
      expect((await request(app).post("/api/v1/auth/refresh").send({ refreshToken: "not-a-real-token" })).status).toBe(401);
    }
    expect((await request(app).post("/api/v1/auth/refresh").send({ refreshToken: "not-a-real-token" })).status).toBe(429);
  });
});

describe("GET /api/v1/me", () => {
  test("returns id, email and null name and phone for a new account", async () => {
    const email = newEmail();
    const { accessToken, user } = sessionBody.parse((await signUp(email)).body);

    const res = await request(app).get("/api/v1/me").set("Authorization", `Bearer ${accessToken}`);
    expect(res.status).toBe(200);
    expect(userBody.parse(res.body)).toEqual({
      id: user.id,
      email,
      name: null,
      phone: null,
      role: "user",
      phoneVerified: false,
      emailVerified: true,
      googleConnected: false,
    });
  });

  test("database connections run in UTC so JS dates match SQL now()", async () => {
    const rows = await prisma.$queryRaw<{ TimeZone: string }[]>`SHOW TIME ZONE`;
    expect(rows[0]?.TimeZone).toBe("UTC");
  });

  test("401 UNAUTHENTICATED without a token or with a forged one", async () => {
    const none = await request(app).get("/api/v1/me");
    expect(none.status).toBe(401);
    expect(errorOf(none).code).toBe("UNAUTHENTICATED");

    const forged = await request(app).get("/api/v1/me").set("Authorization", "Bearer eyJhbGciOiJIUzI1NiJ9.e30.x");
    expect(forged.status).toBe(401);
  });

  test("a still-valid access token stops working once the account is blocked or deleted", async () => {
    const { accessToken, user } = sessionBody.parse((await signUp()).body);
    const me = () => request(app).get("/api/v1/me").set("Authorization", `Bearer ${accessToken}`);

    await prisma.user.update({ where: { id: user.id }, data: { blockedAt: new Date() } });
    const blocked = await me();
    expect([blocked.status, errorOf(blocked).code]).toEqual([403, "ACCOUNT_BLOCKED"]);

    await prisma.user.update({ where: { id: user.id }, data: { blockedAt: null, deletedAt: new Date() } });
    const deleted = await me();
    expect([deleted.status, errorOf(deleted).code]).toEqual([401, "UNAUTHENTICATED"]);
  });

  test("logging out ends the access token at once, not 15 minutes later", async () => {
    const res = await signUpAndConfirm(app, { email: newEmail(), password: PASSWORD, client: "mobile" });
    const { accessToken, refreshToken } = mobileSessionBody.parse(res.body);
    const me = () => request(app).get("/api/v1/me").set("Authorization", `Bearer ${accessToken}`);
    expect((await me()).status).toBe(200);

    expect((await request(app).post("/api/v1/auth/logout").send({ refreshToken })).status).toBe(204);
    const after = await me();
    expect([after.status, errorOf(after).code]).toEqual([401, "TOKEN_EXPIRED"]);
  });

  test("when a stolen refresh token is detected, the thief's access tokens stop working too", async () => {
    const first = await signUpAndConfirm(app, { email: newEmail(), password: PASSWORD, client: "mobile" });
    const stolen = mobileSessionBody.parse(first.body).refreshToken;
    const rotated = mobileSessionBody.omit({ user: true }).parse((await request(app).post("/api/v1/auth/refresh").send({ refreshToken: stolen })).body);
    expect((await request(app).get("/api/v1/me").set("Authorization", `Bearer ${rotated.accessToken}`)).status).toBe(200);

    // Replayed twice (past the one-time grace): theft detected, every session ends.
    await request(app).post("/api/v1/auth/refresh").send({ refreshToken: stolen });
    await request(app).post("/api/v1/auth/refresh").send({ refreshToken: stolen });
    expect((await request(app).get("/api/v1/me").set("Authorization", `Bearer ${rotated.accessToken}`)).status).toBe(401);
  });

  test("an access token without a session id is refused", async () => {
    const { user } = sessionBody.parse((await signUp()).body);
    const secret = new TextEncoder().encode(process.env["JWT_ACCESS_SECRET"] ?? "");
    const noSid = await new SignJWT({ role: "user" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(user.id)
      .setIssuer("rentxplay-api")
      .setAudience("rentxplay")
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(secret);
    const res = await request(app).get("/api/v1/me").set("Authorization", `Bearer ${noSid}`);
    // Genuine but from before session-bound tokens: refresh, don't log out.
    expect([res.status, errorOf(res).code]).toEqual([401, "TOKEN_EXPIRED"]);
  });

  test("429 after 100 requests a minute from one user", async () => {
    const { accessToken } = sessionBody.parse((await signUp()).body);
    const me = () => request(app).get("/api/v1/me").set("Authorization", `Bearer ${accessToken}`);
    for (let i = 0; i < 100; i++) expect((await me()).status).toBe(200);
    expect((await me()).status).toBe(429);
  });
});

const sessionsListBody = z.strictObject({
  data: z.array(
    z.strictObject({
      id: z.uuid(),
      ip: z.string().nullable(),
      userAgent: z.string().nullable(),
      createdAt: z.string(),
      current: z.boolean(),
    }),
  ),
});

describe("session management", () => {
  test("GET /me/sessions lists active sessions without token hashes and marks the current session", async () => {
    const email = newEmail();
    const first = mobileSessionBody.parse((await signUpAndConfirm(app, { email, password: PASSWORD, client: "mobile" }, { "User-Agent": "Phone/1.0" })).body);
    const second = mobileSessionBody.parse((await request(app).post("/api/v1/auth/login").set("User-Agent", "Web/2.0").send({ email, password: PASSWORD, client: "mobile" })).body);

    const res = await request(app).get("/api/v1/me/sessions").set("Authorization", `Bearer ${second.accessToken}`);
    expect(res.status).toBe(200);
    const list = sessionsListBody.parse(res.body).data;
    expect(list).toHaveLength(2);
    expect(list.filter((s) => s.current)).toHaveLength(1);
    expect(list.find((s) => s.current)?.userAgent).toBe("Web/2.0");
    expect(list.find((s) => !s.current)?.userAgent).toBe("Phone/1.0");
    expect(JSON.stringify(res.body)).not.toContain("tokenHash");

    // First token stays valid until revoked.
    expect((await request(app).get("/api/v1/me").set("Authorization", `Bearer ${first.accessToken}`)).status).toBe(200);
  });

  test("DELETE /me/sessions/:id revokes own session and returns 404 for another user's session", async () => {
    const emailA = newEmail();
    const s1 = mobileSessionBody.parse((await signUpAndConfirm(app, { email: emailA, password: PASSWORD, client: "mobile" })).body);
    const s2 = mobileSessionBody.parse((await request(app).post("/api/v1/auth/login").send({ email: emailA, password: PASSWORD, client: "mobile" })).body);
    const other = mobileSessionBody.parse((await signUpAndConfirm(app, { email: newEmail(), password: PASSWORD, client: "mobile" })).body);

    const listA = sessionsListBody.parse((await request(app).get("/api/v1/me/sessions").set("Authorization", `Bearer ${s2.accessToken}`)).body).data;
    const otherSessionOfA = listA.find((s) => !s.current);
    expect(otherSessionOfA).toBeDefined();

    // User B cannot revoke User A's session (BOLA / IDOR -> 404).
    const crossUser = await request(app)
      .delete(`/api/v1/me/sessions/${otherSessionOfA?.id ?? ""}`)
      .set("Authorization", `Bearer ${other.accessToken}`);
    expect(crossUser.status).toBe(404);
    expect((await request(app).get("/api/v1/me").set("Authorization", `Bearer ${s1.accessToken}`)).status).toBe(200);

    // User A revokes their other session: that access token fails immediately.
    const revoke = await request(app)
      .delete(`/api/v1/me/sessions/${otherSessionOfA?.id ?? ""}`)
      .set("Authorization", `Bearer ${s2.accessToken}`);
    expect(revoke.status).toBe(204);
    expect((await request(app).get("/api/v1/me").set("Authorization", `Bearer ${s1.accessToken}`)).status).toBe(401);
    // Still-active session keeps working.
    expect((await request(app).get("/api/v1/me").set("Authorization", `Bearer ${s2.accessToken}`)).status).toBe(200);
    // Revoking again returns 404.
    expect(
      (await request(app).delete(`/api/v1/me/sessions/${otherSessionOfA?.id ?? ""}`).set("Authorization", `Bearer ${s2.accessToken}`)).status,
    ).toBe(404);
  });

  test("POST /auth/logout-all revokes every session and clears rx_refresh cookie when sent", async () => {
    const email = newEmail();
    const webSignup = await signUp(email);
    const webSession = sessionBody.parse(webSignup.body);
    const webCookie = refreshCookie(webSignup);
    const mobileSession = mobileSessionBody.parse(
      (await request(app).post("/api/v1/auth/login").send({ email, password: PASSWORD, client: "mobile" })).body,
    );

    const out = await request(app)
      .post("/api/v1/auth/logout-all")
      .set("Authorization", `Bearer ${webSession.accessToken}`)
      .set("Cookie", webCookie);
    expect(out.status).toBe(204);
    expect(refreshSetCookie(out)).toMatch(/^rx_refresh=;/);

    // Both web and mobile access tokens and refresh tokens are invalidated immediately.
    expect([
      (await request(app).get("/api/v1/me").set("Authorization", `Bearer ${webSession.accessToken}`)).status,
      (await request(app).get("/api/v1/me").set("Authorization", `Bearer ${mobileSession.accessToken}`)).status,
      (await request(app).post("/api/v1/auth/refresh").set("Cookie", webCookie)).status,
      (await request(app).post("/api/v1/auth/refresh").send({ refreshToken: mobileSession.refreshToken })).status,
    ]).toEqual([401, 401, 401, 401]);
  });
});
