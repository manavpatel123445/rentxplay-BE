import { createHash, randomBytes } from "node:crypto";
import { errors as joseErrors, jwtVerify, SignJWT } from "jose";
import { env } from "../../config/env.ts";
import type { UserRole } from "../../generated/prisma/enums.ts";
import { prisma } from "../../lib/db.ts";
import { HttpError } from "../../lib/http-error.ts";

const ISSUER = "rentxplay-api";
const AUDIENCE = "rentxplay";
const ROLES: readonly UserRole[] = ["user", "admin"];
const isUserRole = (value: unknown): value is UserRole => ROLES.some((role) => role === value);

export type DeviceInfo = { userAgent?: string | undefined; ip?: string | undefined };

/**
 * Short-lived JWT (15 minutes) that proves who is calling. Returned in the response body; clients
 * keep it in memory only. Its `exp` claim tells the client when to refresh.
 * `sid` is the refresh-token session it belongs to: when that session ends (logout, rotation,
 * theft detection, too many devices), the access token stops working at once, not 15 minutes later.
 */
export async function signAccessToken(userId: string, role: UserRole, sessionId: string): Promise<string> {
  const expiresAt = new Date(Date.now() + env.auth.accessTtlSeconds * 1000);
  return new SignJWT({ role, sid: sessionId })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(env.auth.accessSecret);
}

export type AccessClaims = { userId: string; role: UserRole; sessionId: string };

export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  try {
    const { payload } = await jwtVerify(token, env.auth.accessSecret, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["HS256"],
    });
    const role = payload["role"];
    const sessionId = payload["sid"];
    if (!payload.sub || !isUserRole(role)) throw new Error("bad claims");
    if (typeof sessionId !== "string" || !UUID.test(sessionId)) {
      // Genuine, but issued before access tokens carried their session (no `sid`): ask the client to
      // refresh once, which returns a session-bound token, instead of logging the user out.
      throw new HttpError(401, "TOKEN_EXPIRED", "Your session expired. Refresh it or log in again.");
    }
    return { userId: payload.sub, role, sessionId };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof joseErrors.JWTExpired) {
      throw new HttpError(401, "TOKEN_EXPIRED", "Your session expired. Refresh it or log in again.");
    }
    throw new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How random tokens (refresh tokens, emailed links) are stored: SHA-256, never the token itself. */
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const hash = hashToken;

/**
 * Long-lived random token (30 days) for getting new access tokens. Only its hash is stored.
 * Returns the token and its row id (the session id put in access tokens).
 */
export async function issueRefreshToken(userId: string, device: DeviceInfo = {}): Promise<{ token: string; sessionId: string }> {
  const token = randomBytes(32).toString("base64url");
  const row = await prisma.refreshToken.create({ data: newTokenRow(userId, token, device), select: { id: true } });
  await pruneSessions(userId);
  return { token, sessionId: row.id };
}

/** Signed-in devices one user may have at once; logging in on another ends the oldest. */
export const MAX_SESSIONS = 10;

/**
 * Keeps a user's sessions bounded: ends active sessions beyond the newest MAX_SESSIONS, and deletes
 * rows that expired more than a refresh lifetime ago. Recently expired rows are kept, so reusing an
 * old stolen token is still recognised as theft.
 */
async function pruneSessions(userId: string) {
  const now = Date.now();
  const extra = await prisma.refreshToken.findMany({
    where: { userId, revokedAt: null, expiresAt: { gt: new Date(now) } },
    orderBy: { createdAt: "desc" },
    skip: MAX_SESSIONS,
    select: { id: true },
  });
  if (extra.length > 0) {
    await prisma.refreshToken.updateMany({ where: { id: { in: extra.map((row) => row.id) } }, data: { revokedAt: new Date(now) } });
  }
  await prisma.refreshToken.deleteMany({
    where: { userId, expiresAt: { lt: new Date(now - env.auth.refreshTtlDays * 86_400_000) } },
  });
}

const invalid = () => new HttpError(401, "INVALID_REFRESH_TOKEN", "Your session ended. Log in again.");

/**
 * How long a just-replaced refresh token still works. Two browser tabs (or an app retrying after a
 * dropped response) often refresh with the same token at the same moment; without this, the second
 * request looks like a stolen token and logs the user out everywhere. Longer than this, reuse still
 * ends every session.
 */
export const REUSE_GRACE_MS = 30_000;

type TokenRow = { revokedAt: Date | null; replacedBy: string | null };

/**
 * True when this token was replaced by a rotation a moment ago and that newer token is still
 * active. Not after logout (no replacement) or once the newer token was itself used or revoked.
 */
async function replacedMomentsAgo(row: TokenRow): Promise<boolean> {
  if (!row.revokedAt || !row.replacedBy) return false;
  if (Date.now() - row.revokedAt.getTime() > REUSE_GRACE_MS) return false;
  const successor = await prisma.refreshToken.findUnique({ where: { id: row.replacedBy }, select: { revokedAt: true } });
  return successor !== null && successor.revokedAt === null;
}

function newTokenRow(userId: string, token: string, device: DeviceInfo) {
  return {
    userId,
    tokenHash: hash(token),
    expiresAt: new Date(Date.now() + env.auth.refreshTtlDays * 86_400_000),
    userAgent: device.userAgent?.slice(0, 300),
    ip: device.ip,
  };
}

/**
 * Uses up a replaced token's one grace refresh, atomically (graceUsedAt goes from null to now), so a
 * second reuse of the same token is treated as theft. False if it was already used.
 */
async function claimGrace(id: string): Promise<boolean> {
  const { count } = await prisma.refreshToken.updateMany({ where: { id, graceUsedAt: null }, data: { graceUsedAt: new Date() } });
  return count === 1;
}

/**
 * Swaps a refresh token for a new one (rotation). A token can be used once: if a used
 * token comes back, it was probably stolen, so every session of that user is ended, except
 * for one parallel refresh within REUSE_GRACE_MS of the rotation.
 */
export async function rotateRefreshToken(token: string, device: DeviceInfo = {}) {
  const current = await prisma.refreshToken.findUnique({
    where: { tokenHash: hash(token) },
    include: { user: { select: { id: true, role: true, blockedAt: true, deletedAt: true } } },
  });
  if (!current) throw invalid();
  const usable = current.expiresAt > new Date() && !current.user.blockedAt && !current.user.deletedAt;

  // Reuse detection comes first, so even an expired stolen token still ends every session.
  if (current.revokedAt) {
    if (usable && (await replacedMomentsAgo(current)) && (await claimGrace(current.id))) {
      // A parallel refresh: give this caller its own fresh token instead of ending every session.
      const nextToken = randomBytes(32).toString("base64url");
      const row = await prisma.refreshToken.create({ data: newTokenRow(current.userId, nextToken, device), select: { id: true } });
      await pruneSessions(current.userId);
      return { refreshToken: nextToken, sessionId: row.id, user: current.user };
    }
    await revokeAllSessions(current.userId);
    throw invalid();
  }
  if (!usable) throw invalid();

  const nextToken = randomBytes(32).toString("base64url");
  const { rotated, sessionId } = await prisma.$transaction(async (tx) => {
    const next = await tx.refreshToken.create({ data: newTokenRow(current.userId, nextToken, device) });
    // Conditional update: if two requests race with the same token, only one links its token.
    const { count } = await tx.refreshToken.updateMany({
      where: { id: current.id, revokedAt: null },
      data: { revokedAt: new Date(), replacedBy: next.id },
    });
    return { rotated: count === 1, sessionId: next.id };
  });
  if (!rotated) {
    // Lost the race. One parallel refresh moments ago is fine: keep the token just created.
    const latest = await prisma.refreshToken.findUnique({ where: { id: current.id }, select: { revokedAt: true, replacedBy: true } });
    if (latest?.revokedAt && (await replacedMomentsAgo(latest)) && (await claimGrace(current.id))) {
      return { refreshToken: nextToken, sessionId, user: current.user };
    }
    await revokeAllSessions(current.userId);
    throw invalid();
  }

  return { refreshToken: nextToken, sessionId, user: current.user };
}

export async function revokeRefreshToken(token: string) {
  await prisma.refreshToken.updateMany({
    where: { tokenHash: hash(token), revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function revokeAllSessions(userId: string) {
  await prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}
