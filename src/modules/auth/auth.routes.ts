import { type CookieOptions, type Request, type Response, Router } from "express";
import { z } from "zod";
import { env } from "../../config/env.ts";
import { HttpError } from "../../lib/http-error.ts";
import { bodyEmail, readCookie } from "../../lib/request.ts";
import { parseBody } from "../../lib/validate.ts";
import { ipKey, rateLimit } from "../../middlewares/rate-limit.ts";
import { clientIpOf } from "../../middlewares/web-proxy.ts";
import { googleCodeSchema, googleSchema, loginSchema, refreshSchema, signupSchema } from "./auth.schemas.ts";
import { login, type PublicUser, signInWithGoogle, signup } from "./auth.service.ts";
import { exchangeGoogleCode, verifyGoogleIdToken } from "./google.ts";
import { revokeRefreshToken, rotateRefreshToken, signAccessToken } from "./tokens.ts";

export const authRouter = Router();

export const REFRESH_COOKIE = "rx_refresh";

/**
 * httpOnly (JavaScript can't read it), Secure (HTTPS only; browsers treat http://localhost as
 * secure, so local dev still works), SameSite=Lax (not sent on cross-site POSTs).
 * Path is the auth routes under the API's /api/v1 prefix, so the cookie never goes anywhere else.
 */
const cookieOptions: CookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "lax",
  path: "/api/v1/auth",
};

/** Aborted when the client goes away before we answer (closed tab, client timeout). */
function abortedWhenGone(res: Response): AbortSignal {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

const device = (req: Request) => ({ userAgent: req.get("user-agent"), ip: clientIpOf(req) });

type Session = { user?: PublicUser; accessToken: string; refreshToken: string };

/** Web: refresh token in the cookie, never in the body. Mobile (Flutter): in the body, no cookie. */
function sendSession(res: Response, status: number, client: "web" | "mobile", session: Session, extra: Record<string, unknown> = {}) {
  const { refreshToken, ...rest } = session;
  const body = { ...rest, ...extra };
  if (client === "mobile") {
    res.status(status).json({ ...body, refreshToken });
    return;
  }
  res.cookie(REFRESH_COOKIE, refreshToken, { ...cookieOptions, maxAge: env.auth.refreshTtlDays * 86_400_000 });
  res.status(status).json(body);
}

// PRD NFR: 5 attempts per 15 minutes per email. Sign-up counts every attempt, per IP and per email.
// Log-in counts only failed attempts, so many people behind one shared mobile IP can still log in:
// - 5 wrong tries per email from one IP: stops guessing from one place;
// - 30 per email from all IPs together: caps guessing from many places, high enough that strangers
//   can't lock the owner out with a handful of wrong passwords (they'd need 30 every 15 minutes);
// - 50 per IP across all emails (high, because one carrier IP can hold many people who mistype).
const FIFTEEN_MINUTES = 15 * 60_000;
/** The email as a bucket key. Over-long values are refused by validation, so they aren't stored as keys. */
const emailOf = (req: Request) => {
  const email = bodyEmail(req);
  return email && email.length <= 254 ? email : null;
};
const ipAndEmailOf = (req: Request) => {
  const email = emailOf(req);
  return email === null ? null : `${ipKey(req)}|${email}`;
};

const signupLimits = [
  rateLimit({ name: "signup:ip", limit: 5, windowMs: FIFTEEN_MINUTES, key: ipKey }),
  rateLimit({ name: "signup:email", limit: 5, windowMs: FIFTEEN_MINUTES, key: emailOf }),
];
const loginLimits = [
  rateLimit({ name: "login:ip", limit: 50, windowMs: FIFTEEN_MINUTES, key: ipKey, count: "failures" }),
  rateLimit({ name: "login:ip+email", limit: 5, windowMs: FIFTEEN_MINUTES, key: ipAndEmailOf, count: "failures" }),
  rateLimit({ name: "login:email", limit: 30, windowMs: FIFTEEN_MINUTES, key: emailOf, count: "failures" }),
];

/** The refresh token the caller sent (body for mobile, cookie for web), if any. */
function sentRefreshToken(req: Request): string | undefined {
  const body = z.object({ refreshToken: z.string().min(1) }).safeParse(req.body);
  return body.success ? body.data.refreshToken : readCookie(req, REFRESH_COOKIE);
}

/**
 * Only invalid refresh tokens count (30 per 15 minutes per IP): real ones can't be guessed, and
 * counting every refresh would log out people who share an IP. Requests with no token at all (a
 * logged-out visitor's app checking for a session) aren't counted, so they can't fill the bucket.
 */
const refreshLimit = rateLimit({
  name: "auth:refresh",
  limit: 30,
  windowMs: FIFTEEN_MINUTES,
  key: (req) => (sentRefreshToken(req) === undefined ? null : ipKey(req)),
  count: "failures",
});

authRouter.post("/signup", ...signupLimits, async (req, res) => {
  const input = parseBody(signupSchema, req.body);
  sendSession(res, 201, input.client, await signup(input, device(req), abortedWhenGone(res)));
});

authRouter.post("/login", ...loginLimits, async (req, res) => {
  const input = parseBody(loginSchema, req.body);
  sendSession(res, 200, input.client, await login(input, device(req), abortedWhenGone(res)));
});

/** Bad or forged Google tokens: 20 per 15 minutes per IP. Successful sign-ins aren't counted. */
const googleLimit = rateLimit({ name: "google:ip", limit: 20, windowMs: FIFTEEN_MINUTES, key: ipKey, count: "failures" });

/** Sign in or sign up with Google: 201 for a new account, 200 otherwise; same body as log-in. */
authRouter.post("/google", googleLimit, async (req, res) => {
  const input = parseBody(googleSchema, req.body);
  // The website must bind its Google tokens to a nonce it created (replay protection); the mobile
  // apps may not support one yet, so for them it stays optional.
  if (req.viaWebProxy && input.nonce === undefined) {
    throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", { nonce: "Sign in with Google again." });
  }
  const google = await verifyGoogleIdToken(input.idToken, input.nonce);
  const { created, passwordRemoved, session } = await signInWithGoogle(google, device(req));
  // passwordRemoved: an existing account was linked and its unverified password removed, so the
  // website can say "Your account now signs in with Google".
  sendSession(res, created ? 201 : 200, input.client, session, { passwordRemoved });
});

/**
 * The website's redirect sign-in with its own button: { code, codeVerifier, redirectUri, nonce }
 * from Google's redirect back. Same answers as POST /auth/google.
 */
authRouter.post("/google/code", googleLimit, async (req, res) => {
  const input = parseBody(googleCodeSchema, req.body);
  const google = await exchangeGoogleCode(input);
  const { created, passwordRemoved, session } = await signInWithGoogle(google, device(req));
  sendSession(res, created ? 201 : 200, input.client, session, { passwordRemoved });
});

authRouter.post("/refresh", refreshLimit, async (req, res) => {
  const input = parseBody(refreshSchema, req.body);
  const token = sentRefreshToken(req);
  if (!token) throw new HttpError(401, "INVALID_REFRESH_TOKEN", "Your session ended. Log in again.");

  const { refreshToken, sessionId, user } = await rotateRefreshToken(token, device(req));
  const accessToken = await signAccessToken(user.id, user.role, sessionId);
  // A token from the body (mobile) comes back in the body. A token from the httpOnly cookie only ever
  // comes back as a cookie, whatever `client` says, so page script can never read it.
  sendSession(res, 200, input.refreshToken ? "mobile" : "web", { accessToken, refreshToken });
});

authRouter.post("/logout", async (req, res) => {
  const input = parseBody(refreshSchema, req.body);
  const token = input.refreshToken ?? readCookie(req, REFRESH_COOKIE);
  if (token) await revokeRefreshToken(token);
  res.clearCookie(REFRESH_COOKIE, cookieOptions);
  res.status(204).end();
});
