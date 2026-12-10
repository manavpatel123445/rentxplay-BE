/**
 * Tests only (left out of the build). Sign-up takes two requests: POST /auth/signup answers 202 and
 * emails a link; POST /auth/signup/confirm with that link's token and the same password makes the
 * account and the session. Emails land in the mailer's test outbox.
 */
import request from "supertest";
import { env } from "../config/env.ts";
import { settleBackground } from "../lib/background.ts";
import { testOutbox } from "../lib/mailer.ts";
import { normaliseEmail } from "../modules/auth/auth.schemas.ts";

type App = Parameters<typeof request>[0];
type SignupBody = { email: string; password: string; client?: "web" | "mobile" } & Record<string, unknown>;

/** The emails sent to this address once background work is done, oldest first. */
export async function emailsTo(address: string) {
  await settleBackground();
  return testOutbox.filter((email) => email.to === normaliseEmail(address));
}

/** The token from the "finish signing up" link in the newest email to this address. */
export async function finishSignupToken(address: string): Promise<string> {
  const email = (await emailsTo(address)).at(-1);
  const match = email?.text.match(new RegExp(`${env.email.webAppUrl}/finish-signup\\?token=([A-Za-z0-9_-]{43})`));
  if (!match?.[1]) throw new Error(`no /finish-signup link emailed to ${address}`);
  return match[1];
}

export const confirmSignup = (
  app: App,
  body: { token: string; password: string; client?: "web" | "mobile" },
  headers: Record<string, string> = {},
) => request(app).post("/api/v1/auth/signup/confirm").set(headers).send(body);

/**
 * The whole sign-up. Returns the confirm response (201 with the session, as sign-up used to), or the
 * sign-up response itself when that wasn't a 202 (validation errors, rate limits).
 */
export async function signUpAndConfirm(app: App, body: SignupBody, headers: Record<string, string> = {}) {
  const started = await request(app).post("/api/v1/auth/signup").set(headers).send(body);
  if (started.status !== 202) return started;
  const token = await finishSignupToken(body.email);
  return confirmSignup(app, { token, password: body.password, ...(body.client && { client: body.client }) }, headers);
}
