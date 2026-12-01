import type { Request, RequestHandler } from "express";
import { prisma } from "../lib/db.ts";
import { HttpError } from "../lib/http-error.ts";
import { verifyAccessToken } from "../modules/auth/tokens.ts";
import { userLimit } from "./rate-limit.ts";

const unauthenticated = () => new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");

/**
 * The caller from `Authorization: Bearer <accessToken>`; throws 401 for a missing or bad token.
 * Also checks the account on every request, so blocking or deleting a user takes effect at once
 * instead of when their 15-minute access token runs out.
 */
async function callerOf(req: Request): Promise<NonNullable<Request["auth"]>> {
  const [scheme, token] = (req.get("authorization") ?? "").split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) throw unauthenticated();
  const caller = await verifyAccessToken(token);

  const account = await prisma.user.findUnique({ where: { id: caller.userId }, select: { blockedAt: true, deletedAt: true } });
  if (!account || account.deletedAt) throw unauthenticated();
  if (account.blockedAt) throw new HttpError(403, "ACCOUNT_BLOCKED", "This account is blocked. Contact support to find out why.");
  return caller;
}

const authenticate: RequestHandler = async (req, _res, next) => {
  req.auth = await callerOf(req);
  next();
};

const authenticateIfSent: RequestHandler = async (req, _res, next) => {
  if (req.get("authorization")) req.auth = await callerOf(req);
  next();
};

/**
 * Lets the request through only with a valid access token for an active account; sets `req.auth`.
 * Then applies the per-user rate limit (100 per minute).
 */
export const requireAuth: RequestHandler[] = [authenticate, userLimit];

/**
 * For public routes that do more for a logged-in caller: sets `req.auth` when an Authorization
 * header is sent (and rejects a bad token), and lets anonymous requests through. Logged-in
 * callers get the per-user rate limit too.
 */
export const optionalAuth: RequestHandler[] = [authenticateIfSent, userLimit];

/** The caller set by requireAuth. Throws 401 if a route forgot to use requireAuth. */
export function authOf(req: Request): NonNullable<Request["auth"]> {
  if (!req.auth) throw unauthenticated();
  return req.auth;
}
