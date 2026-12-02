import { hash, hashSync, verify } from "@node-rs/bcrypt";
import { randomBytes } from "node:crypto";
import { env } from "../../config/env.ts";
import { Prisma, type User } from "../../generated/prisma/client.ts";
import { prisma } from "../../lib/db.ts";
import { HttpError } from "../../lib/http-error.ts";
import { WorkQueue } from "../../lib/work-queue.ts";
import type { LoginInput, SignupInput } from "./auth.schemas.ts";
import type { GoogleIdentity } from "./google.ts";
import { type DeviceInfo, issueRefreshToken, revokeAllSessions, signAccessToken } from "./tokens.ts";

/** What the API returns about the logged-in user (signup, login, GET /me). Never the password hash. */
export function toPublicUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone,
    phoneVerified: user.phoneVerifiedAt !== null,
    /** True once we have proof the user owns the email (today: Google sign-in). */
    emailVerified: user.emailVerifiedAt !== null,
  };
}

export type PublicUser = ReturnType<typeof toPublicUser>;

async function startSession(user: User, device: DeviceInfo) {
  const { token: refreshToken, sessionId } = await issueRefreshToken(user.id, device);
  const accessToken = await signAccessToken(user.id, user.role, sessionId);
  return { user: toPublicUser(user), accessToken, refreshToken };
}

const emailTaken = () =>
  new HttpError(409, "EMAIL_TAKEN", "An account with this email already exists. Log in instead.", {
    email: "An account with this email already exists. Log in instead.",
  });

export async function signup(input: SignupInput, device: DeviceInfo, signal?: AbortSignal) {
  const existing = await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } });
  if (existing) throw emailTaken();

  // Native bcrypt runs on libuv's thread pool, so hashing never blocks other requests.
  const passwordHash = await hashing.run(() => hash(input.password, env.auth.bcryptCost), signal);
  try {
    const user = await prisma.user.create({ data: { email: input.email, passwordHash } });
    return await startSession(user, device);
  } catch (error) {
    // Two sign-ups racing for the same email: the unique index decides.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw emailTaken();
    throw error;
  }
}

/**
 * Every password hash and check goes through this queue. Unbounded, a login rush fills libuv's
 * thread pool and starves everything else that needs it (signing tokens, DNS for new database
 * connections): measured with 2,000 simultaneous logins, every user waited ~2 minutes and plain
 * searches stalled. Capped, the rest of the API stays fast, and past ~10 seconds of queued work
 * new logins get 503 SERVER_BUSY + Retry-After at once (clients retry), instead of hanging.
 */
const hashing = new WorkQueue({
  concurrency: env.auth.hashingThreads,
  // A cost-12 hash takes ~250 ms, so each thread does ~4 per second: 40 per thread ≈ 10 s of work.
  maxWaiting: env.auth.hashingThreads * 40,
  retryAfterSeconds: 5,
});

const NO_MATCH = "That email and password don't match.";

// Compared against when there is no password to check (unknown email, or a Google-only account),
// at the same cost as real hashes, so every failure takes as long as a wrong password and the
// response never reveals which emails have accounts. Its plaintext is random and never stored, so
// nothing can match it; and a match would still be refused below, because the user has no password.
const DUMMY_HASH = hashSync(randomBytes(32).toString("base64url"), env.auth.bcryptCost);

export async function login(input: LoginInput, device: DeviceInfo, signal?: AbortSignal) {
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  const passwordHash = user?.passwordHash ?? null;
  const matches = await hashing.run(() => verify(input.password, passwordHash ?? DUMMY_HASH), signal);
  // Only a real stored hash can grant access: accounts without a password sign in with Google.
  const ok = passwordHash !== null && matches;
  if (!user || !ok || user.deletedAt) {
    throw new HttpError(401, "INVALID_CREDENTIALS", NO_MATCH, { password: NO_MATCH });
  }
  if (user.blockedAt) {
    throw new HttpError(403, "ACCOUNT_BLOCKED", "This account is blocked. Contact support to find out why.");
  }
  return startSession(user, device);
}

/**
 * Connects a Google account to the logged-in user, who has already proven the account is theirs by
 * logging in. The Google email must be the account's email. The password stays. The email counts as
 * verified only if Google is authoritative for it.
 */
export async function connectGoogle(userId: string, google: GoogleIdentity) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
  if (user.googleSub === google.sub) return toPublicUser(user);
  if (user.googleSub !== null) {
    throw new HttpError(409, "GOOGLE_ALREADY_CONNECTED", "A different Google account is already connected to your account.");
  }
  if (google.email !== user.email) {
    throw new HttpError(409, "GOOGLE_EMAIL_MISMATCH", `Use the Google account for ${user.email}.`);
  }
  try {
    const linked = await prisma.user.update({
      where: { id: user.id },
      data: { googleSub: google.sub, ...(google.authoritative && user.emailVerifiedAt === null && { emailVerifiedAt: new Date() }) },
    });
    return toPublicUser(linked);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new HttpError(409, "GOOGLE_ACCOUNT_IN_USE", "That Google account is already used by another GearLoop account.");
    }
    throw error;
  }
}

const blocked = () => new HttpError(403, "ACCOUNT_BLOCKED", "This account is blocked. Contact support to find out why.");

/**
 * Signs in with a verified Google identity (see google.ts), creating or linking the account.
 * - Known Google account (same `sub`): sign in.
 * - An account already has this email, and Google is authoritative for it (@gmail.com or a Workspace
 *   `hd`): link it. Google has just proven this person owns the inbox, but nobody had proven that for
 *   the existing account: whoever registered it may have been someone else, planting a password to
 *   get in later ("pre-account hijacking"). So if the email was unverified, its password is removed
 *   and every session on it ends; from now on the account signs in with Google.
 * - An account already has this email and Google is NOT authoritative: refuse (409
 *   LINK_REQUIRES_PASSWORD). The Google account may belong to whoever owns the address now, not the
 *   person who made our account; they log in with the password and connect Google (POST /me/google).
 * - Otherwise: a new account with no password.
 */
type GoogleSignIn = { created: boolean; passwordRemoved: boolean; session: Awaited<ReturnType<typeof startSession>> };

export async function signInWithGoogle(google: GoogleIdentity, device: DeviceInfo): Promise<GoogleSignIn> {
  const known = await prisma.user.findUnique({ where: { googleSub: google.sub } });
  if (known) {
    if (known.deletedAt) throw new HttpError(401, "UNAUTHENTICATED", "This account was deleted.");
    if (known.blockedAt) throw blocked();
    return { created: false, passwordRemoved: false, session: await startSession(known, device) };
  }

  const existing = await prisma.user.findUnique({ where: { email: google.email } });
  if (existing) {
    if (existing.deletedAt) throw new HttpError(401, "UNAUTHENTICATED", "This account was deleted.");
    if (existing.blockedAt) throw blocked();
    if (existing.googleSub !== null) {
      // The email now belongs to a different Google account than the one linked before.
      throw new HttpError(409, "GOOGLE_ACCOUNT_MISMATCH", "This email is linked to a different Google account. Sign in with that one.");
    }
    if (!google.authoritative) {
      throw new HttpError(
        409,
        "LINK_REQUIRES_PASSWORD",
        "There's already an account with this email. Log in with your password, then connect Google from your account page.",
      );
    }
    const unverified = existing.emailVerifiedAt === null;
    const linked = await prisma.user.update({
      where: { id: existing.id },
      data: { googleSub: google.sub, emailVerifiedAt: new Date(), ...(unverified && { passwordHash: null }) },
    });
    if (unverified) await revokeAllSessions(existing.id);
    return { created: false, passwordRemoved: unverified && existing.passwordHash !== null, session: await startSession(linked, device) };
  }

  try {
    const user = await prisma.user.create({
      data: { email: google.email, googleSub: google.sub, emailVerifiedAt: new Date(), name: google.name?.trim().slice(0, 60) || null },
    });
    return { created: true, passwordRemoved: false, session: await startSession(user, device) };
  } catch (error) {
    // Two first sign-ins racing: the unique indexes decide; the loser signs in as the winner.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return signInWithGoogle(google, device);
    throw error;
  }
}
