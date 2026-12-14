import { hash, hashSync, verify } from "@node-rs/bcrypt";
import { randomBytes } from "node:crypto";
import { env } from "../../config/env.ts";
import { Prisma, type User } from "../../generated/prisma/client.ts";
import { prisma } from "../../lib/db.ts";
import { HttpError } from "../../lib/http-error.ts";
import { runInBackground } from "../../lib/background.ts";
import { sendEmail } from "../../lib/mailer.ts";
import { WorkQueue } from "../../lib/work-queue.ts";
import type { EmailTokenPurpose } from "../../generated/prisma/enums.ts";
import { type ConfirmSignupInput, type LoginInput, NOT_THE_SIGNUP_PASSWORD, type ResetPasswordInput, type SignupInput } from "./auth.schemas.ts";
import {
  accountExistsMessage,
  finishSignupMessage,
  googleConnectedMessage,
  linkTo,
  passwordChangedMessage,
  resetPasswordMessage,
  verifyEmailMessage,
} from "./emails.ts";
import type { GoogleIdentity } from "./google.ts";
import { type DeviceInfo, hashToken, issueRefreshToken, revokeAllSessions, signAccessToken } from "./tokens.ts";

/** What the API returns about the logged-in user (signup, login, GET /me). Never the password hash. */
export function toPublicUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone,
    role: user.role,
    phoneVerified: user.phoneVerifiedAt !== null,
    /** True once we have proof the user owns the email (Google sign-in, or a link we emailed). */
    emailVerified: user.emailVerifiedAt !== null,
    /** True when a Google account is linked, regardless of how this session signed in. */
    googleConnected: user.googleSub !== null,
  };
}

export type PublicUser = ReturnType<typeof toPublicUser>;

async function startSession(user: User, device: DeviceInfo) {
  const { token: refreshToken, sessionId } = await issueRefreshToken(user.id, device);
  const accessToken = await signAccessToken(user.id, user.role, sessionId);
  return { user: toPublicUser(user), accessToken, refreshToken };
}

const SIGNUP_LINK_TTL_MS = 24 * 60 * 60_000;
/** Wrong passwords a sign-up link takes before it stops working. */
const SIGNUP_LINK_TRIES = 5;

/**
 * POST /auth/signup. Answers the same 202 for new and registered emails, so sign-up never tells
 * anyone which emails have accounts. The password is hashed first, for every request, so the
 * response time is the same too; the lookup and the email happen after the response.
 * - New email: a pending sign-up and a "finish signing up" link. No account exists until the link is
 *   used with this same password (confirmSignup), so nobody can plant an account (and a password)
 *   on someone else's address.
 * - Registered email: the owner gets a "you already have an account" email; nothing changes.
 * Deleted or blocked accounts get nothing.
 */
export async function signup(input: SignupInput, signal?: AbortSignal) {
  // Native bcrypt runs on libuv's thread pool, so hashing never blocks other requests.
  const passwordHash = await hashing.run(() => hash(input.password, env.auth.bcryptCost), signal);
  runInBackground("sign-up email", async () => {
    const existing = await prisma.user.findUnique({ where: { email: input.email }, select: { email: true, deletedAt: true, blockedAt: true } });
    if (existing) {
      if (!existing.deletedAt && !existing.blockedAt) await sendEmail(accountExistsMessage(existing.email));
      return;
    }
    const token = randomBytes(32).toString("base64url");
    const link = { passwordHash, tokenHash: hashToken(token), failedTries: 0, expiresAt: new Date(Date.now() + SIGNUP_LINK_TTL_MS) };
    await prisma.pendingSignup.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    // Signing up again replaces the earlier link and password: only the newest email works.
    await prisma.pendingSignup.upsert({ where: { email: input.email }, create: { email: input.email, ...link }, update: link });
    await sendEmail(finishSignupMessage(input.email, linkTo("/finish-signup", token)));
  });
}

/**
 * POST /auth/signup/confirm: the emailed link plus the password chosen at sign-up. Creates the
 * account, already verified (the link proves the inbox), and signs it in. The password check means
 * someone who only has the inbox (not the sign-up) can't finish an account someone else started.
 * After SIGNUP_LINK_TRIES wrong passwords the link stops working.
 */
export async function confirmSignup(input: ConfirmSignupInput, device: DeviceInfo, signal?: AbortSignal) {
  const row = await prisma.pendingSignup.findUnique({ where: { tokenHash: hashToken(input.token) } });
  if (!row || row.expiresAt <= new Date() || row.failedTries >= SIGNUP_LINK_TRIES) throw invalidLink();

  // Take a try before checking the password, in one statement: parallel requests can't all slip
  // past the limit while their checks run. A check that never ran (busy server, caller gone) gives
  // its try back; a wrong password keeps it.
  const { count: tryTaken } = await prisma.pendingSignup.updateMany({
    where: { id: row.id, failedTries: { lt: SIGNUP_LINK_TRIES } },
    data: { failedTries: { increment: 1 } },
  });
  if (tryTaken !== 1) throw invalidLink();
  let matches: boolean;
  try {
    matches = await hashing.run(() => verify(input.password, row.passwordHash), signal);
  } catch (error) {
    await prisma.pendingSignup.updateMany({ where: { id: row.id, failedTries: { gt: 0 } }, data: { failedTries: { decrement: 1 } } });
    throw error;
  }
  if (!matches) throw new HttpError(401, "INVALID_CREDENTIALS", NOT_THE_SIGNUP_PASSWORD, { password: NOT_THE_SIGNUP_PASSWORD });

  let user: User;
  try {
    user = await prisma.$transaction(async (tx) => {
      // Deleting the row is what uses the link up: exactly one request gets past here.
      const { count } = await tx.pendingSignup.deleteMany({ where: { id: row.id, expiresAt: { gt: new Date() } } });
      if (count !== 1) throw invalidLink();
      return tx.user.create({ data: { email: row.email, passwordHash: row.passwordHash, emailVerifiedAt: new Date() } });
    });
  } catch (error) {
    // The address got an account meanwhile (Google sign-in): this link has nothing left to do.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      await prisma.pendingSignup.deleteMany({ where: { id: row.id } });
      throw invalidLink();
    }
    throw error;
  }
  return startSession(user, device);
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
    runInBackground("google connected email", () => sendEmail(googleConnectedMessage(linked.email)));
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
        { email: google.email },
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

// ── Emailed links: verify email, reset password ──────────────────────────────

const LINK_TTL_MS: Record<EmailTokenPurpose, number> = {
  verify_email: 24 * 60 * 60_000,
  // Short: whoever holds the link can take over the account.
  reset_password: 30 * 60_000,
};

const invalidLink = () => new HttpError(400, "INVALID_LINK", "This link has expired or was already used. Ask for a new one.");

/**
 * A new one-time token for this user and purpose, replacing any earlier one: only the newest link
 * works. The link is tied to the address it is sent to.
 */
async function issueLinkToken(user: Pick<User, "id" | "email">, purpose: EmailTokenPurpose): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await prisma.$transaction(async (tx) => {
    // Lock the user row: two requests at once take turns, so the second one deletes the first's link.
    await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${user.id}::uuid FOR UPDATE`;
    await tx.emailToken.deleteMany({ where: { userId: user.id, purpose } });
    await tx.emailToken.create({
      data: { userId: user.id, purpose, email: user.email, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + LINK_TTL_MS[purpose]) },
    });
  });
  return token;
}

/**
 * The unexpired token row and its user, or INVALID_LINK. Also refused when the account was deleted
 * or its email is no longer the one the link was sent to.
 */
async function findLinkToken(token: string, purpose: EmailTokenPurpose) {
  const row = await prisma.emailToken.findUnique({ where: { tokenHash: hashToken(token) }, include: { user: true } });
  if (!row || row.purpose !== purpose || row.expiresAt <= new Date() || row.user.deletedAt || row.user.email !== row.email) {
    throw invalidLink();
  }
  return row;
}

/** Deletes the token if it is still unexpired. True for exactly one caller, so a link works once. */
async function consumeLinkToken(tx: Prisma.TransactionClient, id: string): Promise<boolean> {
  const { count } = await tx.emailToken.deleteMany({ where: { id, expiresAt: { gt: new Date() } } });
  return count === 1;
}

/** Emails a link that proves the user owns their address. */
export async function sendVerificationEmail(user: Pick<User, "id" | "email">) {
  const token = await issueLinkToken(user, "verify_email");
  await sendEmail(verifyEmailMessage(user.email, linkTo("/verify-email", token)));
}

/** POST /me/email/verification: a new link (the old one stops working). */
export async function resendVerificationEmail(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
  if (user.emailVerifiedAt) throw new HttpError(409, "EMAIL_ALREADY_VERIFIED", "Your email is already confirmed.");
  try {
    await sendVerificationEmail(user);
  } catch (error) {
    console.error("verification email failed:", error);
    throw new HttpError(503, "EMAIL_UNAVAILABLE", "We couldn't send the email. Try again in a few minutes.");
  }
}

/**
 * POST /auth/email/verify: the link from the verification email. Works without being logged in
 * (the link may be opened on another device). Answers only with the address, never the profile,
 * since a forwarded link would otherwise show it to someone else.
 */
export async function verifyEmail(token: string) {
  const row = await findLinkToken(token, "verify_email");
  await prisma.$transaction(async (tx) => {
    if (!(await consumeLinkToken(tx, row.id))) throw invalidLink();
    if (row.user.emailVerifiedAt === null) await tx.user.update({ where: { id: row.userId }, data: { emailVerifiedAt: new Date() } });
  });
  return { email: row.email, emailVerified: true };
}

/**
 * POST /auth/password/forgot. Always the same 202, at once, whether or not the email has an account:
 * the lookup and the email happen after the response, so neither the answer nor its timing tells
 * anyone which emails are registered. Google-only accounts get a link to set a first password.
 */
export function requestPasswordReset(email: string) {
  runInBackground("password reset email", async () => {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || user.deletedAt || user.blockedAt) return;
    const token = await issueLinkToken(user, "reset_password");
    await sendEmail(resetPasswordMessage(user.email, linkTo("/reset-password", token), user.passwordHash !== null));
  });
}

/**
 * POST /auth/password/reset. Sets the new password, ends every session (whoever knew the old
 * password is logged out), and marks the email verified: using the link proves the user reads that
 * inbox. It also disconnects Google: for an address that isn't Gmail or Workspace, a Google account
 * only proves someone owned the inbox once (a recycled mailbox, a lapsed domain), and that person
 * must not keep a way in after the real owner takes the account back. Gmail and Workspace accounts
 * reconnect by themselves at the next Google sign-in; others log in and connect Google again.
 * The token is used up only once the new password is hashed, so a busy server (503) or a dropped
 * request doesn't waste the link.
 */
export async function resetPassword(input: ResetPasswordInput, signal?: AbortSignal) {
  const row = await findLinkToken(input.token, "reset_password");
  if (row.user.blockedAt) throw invalidLink();
  const passwordHash = await hashing.run(() => hash(input.password, env.auth.bcryptCost), signal);
  await prisma.$transaction(async (tx) => {
    if (!(await consumeLinkToken(tx, row.id))) throw invalidLink();
    await tx.user.update({
      where: { id: row.userId },
      data: { passwordHash, googleSub: null, ...(row.user.emailVerifiedAt === null && { emailVerifiedAt: new Date() }) },
    });
    await tx.refreshToken.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: new Date() } });
  });
  runInBackground("password changed email", () => sendEmail(passwordChangedMessage(row.user.email)));
}
