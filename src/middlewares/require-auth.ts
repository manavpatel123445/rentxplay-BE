import type { Request, RequestHandler } from "express";
import { prisma } from "../lib/db.ts";
import { HttpError } from "../lib/http-error.ts";
import { verifyAccessToken } from "../modules/auth/tokens.ts";
import { userLimit } from "./rate-limit.ts";

const unauthenticated = () => new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");

/**
 * The caller from `Authorization: Bearer <accessToken>`; throws 401 for a missing or bad token.
 * Also checks the session and account on every request, so logging out, blocking, deleting or
 * changing the role of a user takes effect at once instead of when the 15-minute token runs out.
 */
async function callerOf(req: Request): Promise<NonNullable<Request["auth"]>> {
  const [scheme, token] = (req.get("authorization") ?? "").split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) throw unauthenticated();
  const caller = await verifyAccessToken(token);

  // One query: the session the token belongs to, and its account.
  const session = await prisma.refreshToken.findUnique({
    where: { id: caller.sessionId },
    select: {
      userId: true,
      revokedAt: true,
      expiresAt: true,
      user: { select: { role: true, blockedAt: true, deletedAt: true, emailVerifiedAt: true, phoneVerifiedAt: true } },
    },
  });
  if (!session || session.userId !== caller.userId || session.user.deletedAt) throw unauthenticated();
  if (session.user.blockedAt) throw new HttpError(403, "ACCOUNT_BLOCKED", "This account is blocked. Contact support to find out why.");
  // Logged out, rotated by a refresh, ended by theft detection or the device cap: this access token
  // is finished. TOKEN_EXPIRED tells the client to refresh; if the session is gone that fails too.
  if (session.revokedAt || session.expiresAt <= new Date()) {
    throw new HttpError(401, "TOKEN_EXPIRED", "Your session ended. Refresh it or log in again.");
  }
  // Role and verification flags come from the database, so changes take effect at once.
  return {
    userId: caller.userId,
    role: session.user.role,
    sessionId: caller.sessionId,
    emailVerified: session.user.emailVerifiedAt !== null,
    phoneVerified: session.user.phoneVerifiedAt !== null,
  };
}

const authenticate: RequestHandler = async (req, _res, next) => {
  req.auth = await callerOf(req);
  next();
};

const authenticateIfSent: RequestHandler = async (req, _res, next) => {
  if (req.get("authorization")) {
    try {
      req.auth = await callerOf(req);
    } catch (error) {
      // A public route works for anyone: an expired, forged or blocked token just means "anonymous".
      // Anything the route needs a login for (a saved address) still answers 401 on its own.
      if (!(error instanceof HttpError)) throw error;
    }
  }
  next();
};

/**
 * Lets the request through only with a valid access token for an active account; sets `req.auth`.
 * Then applies the per-user rate limit (100 per minute).
 */
export const requireAuth: RequestHandler[] = [authenticate, userLimit];

/**
 * For public routes that do more for a logged-in caller: sets `req.auth` when a valid access token
 * for an active account is sent, and otherwise treats the request as anonymous (it never refuses
 * one). Logged-in callers get the per-user rate limit too.
 */
export const optionalAuth: RequestHandler[] = [authenticateIfSent, userLimit];

/** The caller set by requireAuth. Throws 401 if a route forgot to use requireAuth. */
export function authOf(req: Request): NonNullable<Request["auth"]> {
  if (!req.auth) throw unauthenticated();
  return req.auth;
}

/**
 * Which verification checks are enforced before creating listings or reporting items.
 * Flip `phone: true` once phone OTP verification endpoints are shipped.
 */
export const VERIFICATION_REQUIREMENTS: { readonly email: boolean; readonly phone: boolean } = {
  email: true,
  phone: false,
};

/** Requires the caller's role in the database to be `admin`. Mount after `requireAuth`. */
export const requireAdmin: RequestHandler = (req, _res, next) => {
  if (authOf(req).role !== "admin") {
    throw new HttpError(403, "FORBIDDEN", "You don't have permission to do that.");
  }
  next();
};

/** Requires the caller to have verified their email (and phone once enabled). Mount after `requireAuth`. */
export const requireVerifiedUser: RequestHandler = (req, _res, next) => {
  const auth = authOf(req);
  if (VERIFICATION_REQUIREMENTS.email && !auth.emailVerified) {
    throw new HttpError(403, "EMAIL_NOT_VERIFIED", "Verify your email address first.");
  }
  if (VERIFICATION_REQUIREMENTS.phone && !auth.phoneVerified) {
    throw new HttpError(403, "PHONE_NOT_VERIFIED", "Verify your phone number first.");
  }
  next();
};
