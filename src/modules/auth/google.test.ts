/**
 * Google sign-in tests. A local RSA key stands in for Google's signing keys, so we can mint real,
 * correctly signed ID tokens, and forged, expired, foreign or unverified ones.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "@jest/globals";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../../app.ts";
import { settleBackground } from "../../lib/background.ts";
import { prisma } from "../../lib/db.ts";
import { testOutbox } from "../../lib/mailer.ts";
import { resetRateLimits } from "../../middlewares/rate-limit.ts";
import { configureWebProxyForTests } from "../../middlewares/web-proxy.ts";
import { signUpAndConfirm } from "../../test-support/signup.ts";
import { configureGoogleForTests } from "./google.ts";

const app = createApp();
const CLIENT_ID = "rentxplay-web.apps.googleusercontent.com";
const run = randomUUID().slice(0, 8);
const newEmail = () => `test-google-${randomUUID().slice(0, 8)}@rentxplay.test`;

/** A password account, signed in: the whole sign-up (the emailed link confirmed), 201 with the session. */
const signUp = (email: string, password = "rentit2026", client?: "mobile") => signUpAndConfirm(app, { email, password, ...(client && { client }) });

/**
 * A password account whose email was never verified, signed in. Sign-up can't make these any more
 * (its link verifies the email), but accounts from before email-first sign-up still exist, and the
 * linking rules must keep treating their passwords as unproven.
 */
async function signUpUnverified(email: string, password = "rentit2026", client?: "mobile") {
  const res = await signUp(email, password, client);
  await prisma.user.update({ where: { email }, data: { emailVerifiedAt: null } });
  return res;
}

type Key = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let googleKey: Key;
let attackerKey: Key;
let googleKeys: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const google = await generateKeyPair("RS256");
  googleKey = google.privateKey;
  attackerKey = (await generateKeyPair("RS256")).privateKey;
  const jwk = { ...(await exportJWK(google.publicKey)), kid: "google-test", alg: "RS256" };
  googleKeys = createLocalJWKSet({ keys: [jwk] });
  configureGoogleForTests({ keys: googleKeys, clientIds: [CLIENT_ID, "rentxplay-android"] });
});

beforeEach(() => {
  resetRateLimits();
  testOutbox.length = 0;
});

afterAll(async () => {
  await settleBackground();
  await prisma.user.deleteMany({ where: { email: { startsWith: "test-google-" } } });
  await prisma.pendingSignup.deleteMany({ where: { email: { startsWith: "test-google-" } } });
  await prisma.$disconnect();
});

/** An ID token as Google would issue it, with any claim overridden. */
function googleToken(
  claims: JWTPayload & { email?: string; email_verified?: boolean | string; name?: string; nonce?: string; hd?: string },
  key: Key = googleKey,
) {
  const { iss = "https://accounts.google.com", aud = CLIENT_ID, exp, iat, ...rest } = claims;
  return new SignJWT({ email_verified: true, ...rest })
    .setProtectedHeader({ alg: "RS256", kid: "google-test" })
    .setIssuer(iss)
    .setAudience(aud)
    .setSubject(claims.sub ?? `google-${randomUUID()}`)
    .setIssuedAt(iat ?? Math.floor(Date.now() / 1000))
    .setExpirationTime(exp ?? "1h")
    .sign(key);
}

const signIn = (idToken: string, client?: "mobile") => request(app).post("/api/v1/auth/google").send({ idToken, ...(client && { client }) });
const session = z.object({
  passwordRemoved: z.boolean(),
  user: z.object({ id: z.uuid(), email: z.string(), emailVerified: z.boolean(), googleConnected: z.boolean(), name: z.string().nullable() }),
  accessToken: z.string(),
});
const errorBody = z.object({
  error: z.object({ code: z.string(), fields: z.record(z.string(), z.string()).optional() }),
});
const errorCode = (res: request.Response) => errorBody.parse(res.body).error.code;

describe("POST /api/v1/auth/google", () => {
  test("a new Google user gets a verified account without a password; the next sign-in is the same account", async () => {
    const email = newEmail();
    const sub = `google-${run}-new`;
    const first = await signIn(await googleToken({ sub, email, name: "Riya P." }));
    expect(first.status).toBe(201);
    const created = session.parse(first.body);
    expect(created.passwordRemoved).toBe(false);
    expect(created.user).toMatchObject({ email, emailVerified: true, googleConnected: true, name: "Riya P." });

    const again = await signIn(await googleToken({ sub, email }));
    expect(again.status).toBe(200);
    expect(session.parse(again.body).user.id).toBe(created.user.id);

    // No password exists, so password log-in can't get in (same answer as a wrong password).
    const pw = await request(app).post("/api/v1/auth/login").send({ email, password: "anything-1" });
    expect([pw.status, errorCode(pw)]).toEqual([401, "INVALID_CREDENTIALS"]);
  });

  test("password log-in can never open an account that has no password", async () => {
    // A Google-only account, and a password account whose unverified password was removed by linking.
    const googleOnly = newEmail();
    expect((await signIn(await googleToken({ email: googleOnly }))).status).toBe(201);
    const linked = newEmail();
    expect((await signUpUnverified(linked)).status).toBe(201);
    expect((await signIn(await googleToken({ email: linked, hd: "rentxplay.test" }))).status).toBe(200);

    // The old dummy-hash plaintext, empty-ish and common guesses: always the generic 401, no session.
    for (const email of [googleOnly, linked]) {
      for (const password of ["not-a-real-password-1", "rentit2026", "password1"]) {
        resetRateLimits();
        const res = await request(app).post("/api/v1/auth/login").send({ email, password, client: "mobile" });
        expect([res.status, errorCode(res)]).toEqual([401, "INVALID_CREDENTIALS"]);
        expect(res.body).not.toHaveProperty("accessToken");
      }
    }
  });

  test("the mobile app gets the refresh token in the body", async () => {
    const res = await signIn(await googleToken({ email: newEmail() }), "mobile");
    expect(res.status).toBe(201);
    expect(z.object({ refreshToken: z.string() }).parse(res.body).refreshToken.length).toBeGreaterThan(20);
  });

  test("refuses tokens that aren't genuine Google tokens for this app", async () => {
    const email = newEmail();
    const cases: [string, Promise<string>, string][] = [
      ["signed by someone else's key", googleToken({ email }, attackerKey), "INVALID_GOOGLE_TOKEN"],
      ["issued for another app", googleToken({ email, aud: "someone-elses-app" }), "INVALID_GOOGLE_TOKEN"],
      ["not issued by Google", googleToken({ email, iss: "https://evil.example" }), "INVALID_GOOGLE_TOKEN"],
      ["expired", googleToken({ email, exp: Math.floor(Date.now() / 1000) - 120 }), "INVALID_GOOGLE_TOKEN"],
      ["unsigned (alg: none)", Promise.resolve(`${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "x", email, email_verified: true, aud: CLIENT_ID, iss: "https://accounts.google.com" })).toString("base64url")}.`), "INVALID_GOOGLE_TOKEN"],
      ["not a token at all", Promise.resolve("not-a-token"), "INVALID_GOOGLE_TOKEN"],
    ];
    for (const [, token, code] of cases) {
      const res = await signIn(await token);
      expect([res.status, errorCode(res)]).toEqual([401, code]);
    }
    expect(await prisma.user.count({ where: { email } })).toBe(0);
  });

  test("refuses a genuine token issued more than 10 minutes ago (limits replay of a leaked token)", async () => {
    const old = await googleToken({ email: newEmail(), iat: Math.floor(Date.now() / 1000) - 11 * 60 });
    const res = await signIn(old);
    expect([res.status, errorCode(res)]).toEqual([401, "INVALID_GOOGLE_TOKEN"]);
  });

  test("refuses an email Google hasn't verified (the address may not exist or belong to them)", async () => {
    const email = newEmail();
    for (const unverified of [false, "false"]) {
      const res = await signIn(await googleToken({ email, email_verified: unverified }));
      expect([res.status, errorCode(res)]).toEqual([403, "EMAIL_NOT_VERIFIED"]);
    }
    expect(await prisma.user.count({ where: { email } })).toBe(0);
  });

  test("taking back a pre-registered email (Workspace account): Google proves ownership, the planted password stops working", async () => {
    // Someone signed up first with the victim's email and a password they know. (Sign-up can't do this
    // any more: its link must be opened from the inbox. Accounts planted before that still exist.)
    const email = newEmail();
    const planted = await signUpUnverified(email, "attacker-pass-1", "mobile");
    expect(planted.status).toBe(201);
    const plantedRefresh = z.object({ refreshToken: z.string() }).parse(planted.body).refreshToken;

    // The real owner signs in with Google: same account, now verified.
    const owner = await signIn(await googleToken({ sub: `google-${run}-owner`, email, hd: "rentxplay.test" }));
    expect(owner.status).toBe(200);
    expect(session.parse(owner.body).user).toMatchObject({ email, emailVerified: true });
    expect(session.parse(owner.body).passwordRemoved).toBe(true);

    resetRateLimits();
    expect((await request(app).post("/api/v1/auth/login").send({ email, password: "attacker-pass-1" })).status).toBe(401);
    expect((await request(app).post("/api/v1/auth/refresh").send({ refreshToken: plantedRefresh })).status).toBe(401);
  });

  test("a @gmail.com address is linked automatically (Google is its authority)", async () => {
    const email = `test-google-${randomUUID().slice(0, 8)}@gmail.com`;
    expect((await signUpUnverified(email)).status).toBe(201);
    const res = await signIn(await googleToken({ email }));
    expect(res.status).toBe(200);
    expect(session.parse(res.body)).toMatchObject({ passwordRemoved: true, user: { email, emailVerified: true } });
  });

  test("any other address is NOT linked automatically: the existing account keeps its password", async () => {
    // e.g. an old company address whose domain someone else now owns, with a fresh Google account on it.
    const email = newEmail();
    expect((await signUp(email)).status).toBe(201);
    const res = await signIn(await googleToken({ sub: `google-${run}-newowner`, email }));
    expect([res.status, errorCode(res)]).toEqual([409, "LINK_REQUIRES_PASSWORD"]);
    expect(errorBody.parse(res.body).error.fields).toEqual({ email });

    const account = await prisma.user.findUnique({ where: { email }, select: { googleSub: true, passwordHash: true } });
    expect(account).toMatchObject({ googleSub: null });
    expect(account?.passwordHash).not.toBeNull();
    resetRateLimits();
    expect((await request(app).post("/api/v1/auth/login").send({ email, password: "rentit2026" })).status).toBe(200);
  });

  test("a logged-in user connects Google with POST /me/google, then can sign in with it", async () => {
    const email = newEmail();
    const signup = await signUpUnverified(email, "rentit2026", "mobile");
    const { accessToken } = z.object({ accessToken: z.string() }).parse(signup.body);
    const connect = (idToken: string) => request(app).post("/api/v1/me/google").set("Authorization", `Bearer ${accessToken}`).send({ idToken });
    const sub = `google-${run}-connect`;

    // The Google account must be for this account's email.
    const other = await connect(await googleToken({ sub, email: newEmail() }));
    expect([other.status, errorCode(other)]).toEqual([409, "GOOGLE_EMAIL_MISMATCH"]);

    const ok = await connect(await googleToken({ sub, email }));
    expect(ok.status).toBe(200);
    // Not a Gmail/Workspace address: Google's word doesn't verify the email, and the password stays.
    expect(z.object({ email: z.string(), emailVerified: z.boolean(), googleConnected: z.boolean() }).parse(ok.body)).toMatchObject({
      email,
      emailVerified: false,
      googleConnected: true,
    });
    await settleBackground();
    expect(testOutbox.some((msg) => msg.to === email && /google sign-in was connected/i.test(msg.subject))).toBe(true);

    // Reconnecting the exact same Google account is idempotent and sends no duplicate security alert.
    testOutbox.length = 0;
    expect((await connect(await googleToken({ sub, email }))).status).toBe(200);
    await settleBackground();
    expect(testOutbox.filter((msg) => msg.to === email)).toHaveLength(0);

    const viaGoogle = await signIn(await googleToken({ sub, email }));
    expect([viaGoogle.status, session.parse(viaGoogle.body).user.email]).toEqual([200, email]);
    resetRateLimits();
    const viaPassword = await request(app).post("/api/v1/auth/login").send({ email, password: "rentit2026" });
    expect(viaPassword.status).toBe(200);
    expect(z.object({ user: z.object({ googleConnected: z.boolean() }) }).parse(viaPassword.body).user.googleConnected).toBe(true);

    // A second, different Google account can't be connected on top.
    const second = await connect(await googleToken({ sub: `google-${run}-connect-2`, email }));
    expect([second.status, errorCode(second)]).toEqual([409, "GOOGLE_ALREADY_CONNECTED"]);
  });

  test("a Google account already used by another user can't be connected", async () => {
    const sub = `google-${run}-taken`;
    const email = newEmail();
    expect((await signIn(await googleToken({ sub, email }))).status).toBe(201);
    const other = await signUp(newEmail(), "rentit2026", "mobile");
    const { accessToken, user } = z.object({ accessToken: z.string(), user: z.object({ email: z.string() }) }).parse(other.body);
    const res = await request(app)
      .post("/api/v1/me/google")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ idToken: await googleToken({ sub, email: user.email }) });
    expect([res.status, errorCode(res)]).toEqual([409, "GOOGLE_ACCOUNT_IN_USE"]);
  });

  test("the same email can't be taken over by a second Google account", async () => {
    const email = newEmail();
    expect((await signIn(await googleToken({ sub: `google-${run}-a`, email }))).status).toBe(201);
    const other = await signIn(await googleToken({ sub: `google-${run}-b`, email }));
    expect([other.status, errorCode(other)]).toEqual([409, "GOOGLE_ACCOUNT_MISMATCH"]);
  });

  test("blocked accounts can't sign in with Google", async () => {
    const email = newEmail();
    const sub = `google-${run}-blocked`;
    const user = session.parse((await signIn(await googleToken({ sub, email }))).body).user;
    await prisma.user.update({ where: { id: user.id }, data: { blockedAt: new Date() } });
    const res = await signIn(await googleToken({ sub, email }));
    expect([res.status, errorCode(res)]).toEqual([403, "ACCOUNT_BLOCKED"]);
  });

  test("first sign-ins racing for one Google account create one user", async () => {
    const email = newEmail();
    const sub = `google-${run}-race`;
    const tokens = await Promise.all(Array.from({ length: 5 }, () => googleToken({ sub, email })));
    const results = await Promise.all(tokens.map((token) => signIn(token)));
    expect(results.every((res) => res.status === 200 || res.status === 201)).toBe(true);
    expect(new Set(results.map((res) => session.parse(res.body).user.id)).size).toBe(1);
    expect(await prisma.user.count({ where: { email } })).toBe(1);
  });

  test("the website must send a nonce that matches the token; the mobile app may omit it", async () => {
    const PROXY_SECRET = "test-web-proxy-secret-0123456789-abcdefghij";
    configureWebProxyForTests(PROXY_SECRET);
    try {
      const viaWebsite = (body: Record<string, unknown>) =>
        request(app).post("/api/v1/auth/google").set({ "X-Web-Proxy-Key": PROXY_SECRET, "X-Client-IP": "203.0.113.50" }).send(body);
      const nonce = randomUUID();

      const missing = await viaWebsite({ idToken: await googleToken({ email: newEmail(), nonce }) });
      expect([missing.status, errorCode(missing)]).toEqual([400, "VALIDATION_FAILED"]);

      const wrong = await viaWebsite({ idToken: await googleToken({ email: newEmail(), nonce }), nonce: randomUUID() });
      expect([wrong.status, errorCode(wrong)]).toEqual([401, "INVALID_GOOGLE_TOKEN"]);

      const tokenWithout = await viaWebsite({ idToken: await googleToken({ email: newEmail() }), nonce });
      expect([tokenWithout.status, errorCode(tokenWithout)]).toEqual([401, "INVALID_GOOGLE_TOKEN"]);

      expect((await viaWebsite({ idToken: await googleToken({ email: newEmail(), nonce }), nonce })).status).toBe(201);
    } finally {
      configureWebProxyForTests(undefined);
    }
    // Directly (mobile app), a token without a nonce is still accepted...
    expect((await signIn(await googleToken({ email: newEmail() }))).status).toBe(201);
    // ...but a website token (made with a nonce) can't be replayed directly without it.
    const replay = await signIn(await googleToken({ email: newEmail(), nonce: randomUUID() }));
    expect([replay.status, errorCode(replay)]).toEqual([401, "INVALID_GOOGLE_TOKEN"]);
  });

  test("429 after 20 bad tokens from one IP in 15 minutes", async () => {
    for (let i = 0; i < 20; i++) expect((await signIn("forged")).status).toBe(401);
    expect((await signIn("forged")).status).toBe(429);
  });

  test("503 when Google sign-in isn't configured", async () => {
    const [keys] = [createLocalJWKSet({ keys: [] })];
    configureGoogleForTests({ keys, clientIds: [] });
    const res = await signIn("anything");
    expect([res.status, errorCode(res)]).toEqual([503, "GOOGLE_SIGNIN_UNAVAILABLE"]);
  });
});

describe("POST /api/v1/auth/google/code (the website's redirect sign-in)", () => {
  const SECRET = "test-client-secret";
  const REDIRECT = "http://localhost:3000/auth/google/callback";
  const VERIFIER = "v".repeat(43);
  /** What our fake Google token endpoint received last, and what it answers next. */
  let lastRequest: URLSearchParams | undefined;
  let nextReply: () => Response = () => Response.json({ error: "invalid_grant" }, { status: 400 });

  beforeAll(() => {
    configureGoogleForTests({
      keys: googleKeys,
      clientIds: [CLIENT_ID],
      webClientId: CLIENT_ID,
      clientSecret: SECRET,
      postToGoogle: (body) => {
        lastRequest = body;
        return Promise.resolve(nextReply());
      },
    });
  });

  /** Google answering the code exchange with an ID token carrying these claims. */
  const googleAnswers = async (claims: Parameters<typeof googleToken>[0]) => {
    const idToken = await googleToken(claims);
    nextReply = () => Response.json({ access_token: "x", id_token: idToken, token_type: "Bearer", expires_in: 3599 });
  };
  const exchange = (body: Record<string, unknown>) => request(app).post("/api/v1/auth/google/code").send(body);

  test("swaps the code for a verified identity and signs in; sends Google the PKCE verifier and our secret", async () => {
    const email = newEmail();
    const nonce = randomUUID();
    await googleAnswers({ email, nonce, name: "Code User" });
    const res = await exchange({ code: "4/one-time-code", codeVerifier: VERIFIER, redirectUri: REDIRECT, nonce, client: "mobile" });
    expect(res.status).toBe(201);
    expect(session.parse(res.body).user).toMatchObject({ email, emailVerified: true, name: "Code User" });
    expect(Object.fromEntries(lastRequest ?? [])).toEqual({
      grant_type: "authorization_code",
      code: "4/one-time-code",
      code_verifier: VERIFIER,
      redirect_uri: REDIRECT,
      client_id: CLIENT_ID,
      client_secret: SECRET,
    });
  });

  test("the nonce must match the one inside Google's ID token", async () => {
    await googleAnswers({ email: newEmail(), nonce: randomUUID() });
    const res = await exchange({ code: "c", codeVerifier: VERIFIER, redirectUri: REDIRECT, nonce: randomUUID() });
    expect([res.status, errorCode(res)]).toEqual([401, "INVALID_GOOGLE_TOKEN"]);
  });

  test("a used, expired or mismatched code is a 401 the user can retry", async () => {
    nextReply = () => Response.json({ error: "invalid_grant", error_description: "Bad Request" }, { status: 400 });
    const res = await exchange({ code: "used", codeVerifier: VERIFIER, redirectUri: REDIRECT, nonce: randomUUID() });
    expect([res.status, errorCode(res)]).toEqual([401, "INVALID_GOOGLE_CODE"]);
  });

  test("a rejected client secret is our configuration: 503, not the user's fault", async () => {
    nextReply = () => Response.json({ error: "invalid_client" }, { status: 401 });
    const res = await exchange({ code: "c", codeVerifier: VERIFIER, redirectUri: REDIRECT, nonce: randomUUID() });
    expect([res.status, errorCode(res)]).toEqual([503, "GOOGLE_SIGNIN_UNAVAILABLE"]);
  });

  test("the same linking rules apply: a non-Gmail existing account isn't linked", async () => {
    const email = newEmail();
    expect((await signUp(email)).status).toBe(201);
    const nonce = randomUUID();
    await googleAnswers({ email, nonce });
    const res = await exchange({ code: "c", codeVerifier: VERIFIER, redirectUri: REDIRECT, nonce });
    expect([res.status, errorCode(res)]).toEqual([409, "LINK_REQUIRES_PASSWORD"]);
    expect(errorBody.parse(res.body).error.fields).toEqual({ email });
  });

  test("connects Google to the logged-in account with POST /me/google/code", async () => {
    const email = newEmail();
    const signup = await signUp(email, "rentit2026", "mobile");
    const { accessToken } = z.object({ accessToken: z.string() }).parse(signup.body);
    const nonce = randomUUID();
    await googleAnswers({ email, nonce });
    const res = await request(app)
      .post("/api/v1/me/google/code")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ code: "c", codeVerifier: VERIFIER, redirectUri: REDIRECT, nonce });
    expect(res.status).toBe(200);
    expect(z.object({ googleConnected: z.boolean() }).parse(res.body).googleConnected).toBe(true);
    expect(await prisma.user.findUnique({ where: { email }, select: { googleSub: true } })).not.toMatchObject({ googleSub: null });
  });

  test("connecting Google: 429 after 20 failed codes from one user in 15 minutes", async () => {
    const signup = await signUp(newEmail(), "rentit2026", "mobile");
    const { accessToken } = z.object({ accessToken: z.string() }).parse(signup.body);
    resetRateLimits();
    nextReply = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    const connect = () =>
      request(app)
        .post("/api/v1/me/google/code")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({ code: "junk", codeVerifier: VERIFIER, redirectUri: REDIRECT, nonce: randomUUID() });
    for (let i = 0; i < 20; i++) expect((await connect()).status).toBe(401);
    expect((await connect()).status).toBe(429);
  });

  test("400 for a missing or malformed PKCE verifier, nonce or redirect URI", async () => {
    const res = await exchange({ code: "c", codeVerifier: "short", redirectUri: "not a url" });
    expect([res.status, errorCode(res)]).toEqual([400, "VALIDATION_FAILED"]);
  });

  test("503 when no client secret is configured", async () => {
    configureGoogleForTests({ keys: googleKeys, clientIds: [CLIENT_ID], webClientId: CLIENT_ID });
    const res = await exchange({ code: "c", codeVerifier: VERIFIER, redirectUri: REDIRECT, nonce: randomUUID() });
    expect([res.status, errorCode(res)]).toEqual([503, "GOOGLE_SIGNIN_UNAVAILABLE"]);
  });
});
