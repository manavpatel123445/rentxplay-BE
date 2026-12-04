import { type Request, Router } from "express";
import { prisma } from "../../lib/db.ts";
import { HttpError } from "../../lib/http-error.ts";
import { readCookie } from "../../lib/request.ts";
import { isUuid, parseBody } from "../../lib/validate.ts";
import { rateLimit } from "../../middlewares/rate-limit.ts";
import { authOf, requireAuth } from "../../middlewares/require-auth.ts";
import { cookieOptions, REFRESH_COOKIE } from "../auth/auth.routes.ts";
import { connectGoogle, resendVerificationEmail, toPublicUser } from "../auth/auth.service.ts";
import { googleCodeLinkSchema, googleLinkSchema } from "../auth/auth.schemas.ts";
import { exchangeGoogleCode, verifyGoogleIdToken } from "../auth/google.ts";
import { hashToken } from "../auth/tokens.ts";

export const meRouter = Router();

/** The logged-in user's own profile. */
meRouter.get("/me", ...requireAuth, async (req, res) => {
  // requireAuth has already turned away blocked and deleted accounts.
  const user = await prisma.user.findUnique({ where: { id: authOf(req).userId } });
  if (!user) throw new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
  res.json(toPublicUser(user));
});

/** Active (non-revoked, non-expired) sessions for the logged-in user; never exposes token hashes. */
meRouter.get("/me/sessions", ...requireAuth, async (req, res) => {
  const auth = authOf(req);
  const cookieToken = readCookie(req, REFRESH_COOKIE);
  const cookieHash = cookieToken ? hashToken(cookieToken) : undefined;
  const rows = await prisma.refreshToken.findMany({
    where: { userId: auth.userId, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    select: { id: true, ip: true, userAgent: true, createdAt: true, tokenHash: true },
  });
  res.json({
    data: rows.map((row) => ({
      id: row.id,
      ip: row.ip,
      userAgent: row.userAgent,
      createdAt: row.createdAt.toISOString(),
      current: row.id === auth.sessionId || (cookieHash !== undefined && row.tokenHash === cookieHash),
    })),
  });
});

/** Revokes one session owned by the caller; returns 404 for unknown or another user's session. */
meRouter.delete("/me/sessions/:id", ...requireAuth, async (req: Request<{ id: string }>, res) => {
  const id = req.params.id;
  if (!isUuid(id)) throw new HttpError(404, "NOT_FOUND", "Session not found.");
  const auth = authOf(req);
  const { count } = await prisma.refreshToken.updateMany({
    where: { id, userId: auth.userId, revokedAt: null, expiresAt: { gt: new Date() } },
    data: { revokedAt: new Date() },
  });
  if (count === 0) throw new HttpError(404, "NOT_FOUND", "Session not found.");
  if (id === auth.sessionId && readCookie(req, REFRESH_COOKIE) !== undefined) {
    res.clearCookie(REFRESH_COOKIE, cookieOptions);
  }
  res.status(204).end();
});

/**
 * Connect Google to the logged-in account: { idToken, nonce } from Google Sign-In, as for
 * POST /auth/google (the nonce is required through the website). → the updated profile.
 */
/**
 * Failed Google connects: 20 per 15 minutes per user, like sign-in's per-IP limit. Each attempt is a
 * call to Google with our client credentials, so junk codes must not be able to hammer it.
 */
const connectLimit = rateLimit({ name: "google:connect", limit: 20, windowMs: 15 * 60_000, key: (req) => req.auth?.userId ?? null, count: "failures" });

meRouter.post("/me/google", ...requireAuth, connectLimit, async (req, res) => {
  const input = parseBody(googleLinkSchema, req.body);
  if (req.viaWebProxy && input.nonce === undefined) {
    throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", { nonce: "Sign in with Google again." });
  }
  const google = await verifyGoogleIdToken(input.idToken, input.nonce);
  res.json(await connectGoogle(authOf(req).userId, google));
});

/** Connect Google to the logged-in account through the website's redirect sign-in (see POST /auth/google/code). */
meRouter.post("/me/google/code", ...requireAuth, connectLimit, async (req, res) => {
  const input = parseBody(googleCodeLinkSchema, req.body);
  res.json(await connectGoogle(authOf(req).userId, await exchangeGoogleCode(input)));
});

/** A new verification email (the previous link stops working): 3 per 15 minutes per user. 202, no body. */
const resendLimit = rateLimit({ name: "email:resend", limit: 3, windowMs: 15 * 60_000, key: (req) => req.auth?.userId ?? null });

meRouter.post("/me/email/verification", ...requireAuth, resendLimit, async (req, res) => {
  await resendVerificationEmail(authOf(req).userId);
  res.status(202).end();
});
