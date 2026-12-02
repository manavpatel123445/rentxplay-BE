import { Router } from "express";
import { prisma } from "../../lib/db.ts";
import { HttpError } from "../../lib/http-error.ts";
import { rateLimit } from "../../middlewares/rate-limit.ts";
import { authOf, requireAuth } from "../../middlewares/require-auth.ts";
import { parseBody } from "../../lib/validate.ts";
import { connectGoogle, resendVerificationEmail, toPublicUser } from "../auth/auth.service.ts";
import { googleCodeLinkSchema, googleLinkSchema } from "../auth/auth.schemas.ts";
import { exchangeGoogleCode, verifyGoogleIdToken } from "../auth/google.ts";

export const meRouter = Router();

/** The logged-in user's own profile. */
meRouter.get("/me", ...requireAuth, async (req, res) => {
  // requireAuth has already turned away blocked and deleted accounts.
  const user = await prisma.user.findUnique({ where: { id: authOf(req).userId } });
  if (!user) throw new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
  res.json(toPublicUser(user));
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
