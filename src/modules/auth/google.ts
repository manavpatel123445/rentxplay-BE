import { timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, errors as joseErrors, type JWTVerifyGetKey, jwtVerify } from "jose";
import { z } from "zod";
import { env } from "../../config/env.ts";
import { HttpError } from "../../lib/http-error.ts";
import { normaliseEmail } from "./auth.schemas.ts";

/**
 * Google Sign-In (FR-03). The app gets an ID token from Google and sends it here; we never trust
 * an email the client typed or claims about it. A token is accepted only when:
 * - Google signed it (RS256, checked against Google's published keys),
 * - it was issued by Google (`iss`) for one of OUR client ids (`aud`) and hasn't expired,
 * - Google says the email is verified (`email_verified: true`): the person controls that inbox.
 */

const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const GOOGLE_KEYS_URL = new URL("https://www.googleapis.com/oauth2/v3/certs");

// Google's keys are fetched on first use, cached, and refetched when Google rotates them.
let keys: JWTVerifyGetKey = createRemoteJWKSet(GOOGLE_KEYS_URL);
let clientIds: string[] = env.google.clientIds;

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
type PostToGoogle = (body: URLSearchParams) => Promise<Response>;
let webClientId = env.google.webClientId;
let clientSecret = env.google.clientSecret;
let postToGoogle: PostToGoogle = (body) =>
  fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(10_000),
  });

/** Tests only: verify against local keys and client ids, and fake Google's token endpoint. */
export function configureGoogleForTests(options: {
  keys: JWTVerifyGetKey;
  clientIds: string[];
  webClientId?: string;
  clientSecret?: string;
  postToGoogle?: PostToGoogle;
}) {
  keys = options.keys;
  clientIds = options.clientIds;
  webClientId = options.webClientId;
  clientSecret = options.clientSecret;
  if (options.postToGoogle) postToGoogle = options.postToGoogle;
}

const claims = z.object({
  /** Google's stable user id. Emails can change; this can't. */
  sub: z.string().min(1).max(255),
  email: z.string().min(3).max(254),
  // A boolean today; some older tokens sent the string "true".
  email_verified: z.union([z.boolean(), z.enum(["true", "false"])]).transform((value) => value === true || value === "true"),
  name: z.string().max(200).optional(),
  nonce: z.string().optional(),
  /** Google Workspace domain; absent for consumer accounts. */
  hd: z.string().max(253).optional(),
});

/** Constant-time comparison (byte lengths, so non-ASCII text can't make timingSafeEqual throw). */
function sameText(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * `authoritative`: Google is the authority for this email, so it may be linked to an existing account
 * without asking for that account's password. Google's rule: the address is @gmail.com, or the token
 * has `hd` (a Google Workspace account, whose domain Google manages). For any other address Google
 * warns `email_verified` "may be true even if ownership changed" (an expired domain bought by someone
 * else, a recycled mailbox), so it only proves the email at the time the Google account was made.
 */
export type GoogleIdentity = { sub: string; email: string; name: string | undefined; authoritative: boolean };

const GMAIL = /@(gmail|googlemail)\.com$/;

const invalid = () => new HttpError(401, "INVALID_GOOGLE_TOKEN", "Google sign-in didn't work. Try again.");
const unavailable = () => new HttpError(503, "GOOGLE_SIGNIN_UNAVAILABLE", "Google sign-in isn't available right now. Use your email and password.");

/** Things wrong with the token itself (forged, expired, for another app…), as opposed to our network. */
const TOKEN_PROBLEMS = [
  joseErrors.JWTExpired,
  joseErrors.JWTClaimValidationFailed,
  joseErrors.JWTInvalid,
  joseErrors.JWSInvalid,
  joseErrors.JWSSignatureVerificationFailed,
  joseErrors.JWKSNoMatchingKey,
  joseErrors.JWKSMultipleMatchingKeys,
  joseErrors.JOSEAlgNotAllowed,
  joseErrors.JOSENotSupported,
];

/**
 * `expectedNonce`: when given, the token's `nonce` claim must equal it. The website creates a fresh
 * random nonce per sign-in and passes it to Google, so a token stolen from one sign-in can't be
 * replayed in another.
 */
export async function verifyGoogleIdToken(idToken: string, expectedNonce?: string): Promise<GoogleIdentity> {
  if (clientIds.length === 0) throw unavailable();

  let payload: unknown;
  try {
    ({ payload } = await jwtVerify(idToken, keys, {
      issuer: GOOGLE_ISSUERS,
      audience: clientIds,
      algorithms: ["RS256"],
      clockTolerance: 30,
      // Google tokens are valid for an hour, but ours are used right after they're issued. Accepting
      // only fresh ones shortens how long a token that leaked somewhere can be replayed.
      maxTokenAge: "10 minutes",
    }));
  } catch (error) {
    if (TOKEN_PROBLEMS.some((problem) => error instanceof problem)) throw invalid();
    // Couldn't reach Google's keys (network, timeout): not the user's fault.
    console.error("google sign-in:", error instanceof Error ? error.message : error);
    throw unavailable();
  }

  const parsed = claims.safeParse(payload);
  if (!parsed.success) throw invalid();
  // A token made with a nonce must come with that same nonce. This binds the token to the sign-in that
  // asked for it only when a trusted party supplies the nonce (the website's server, from its own
  // cookie). It does NOT stop replay by someone who holds the token: the nonce is readable inside it.
  // Against that, tokens are only accepted while fresh (maxTokenAge above).
  const tokenNonce = parsed.data.nonce;
  if (tokenNonce !== undefined || expectedNonce !== undefined) {
    if (tokenNonce === undefined || expectedNonce === undefined || !sameText(tokenNonce, expectedNonce)) throw invalid();
  }
  if (!parsed.data.email_verified) {
    throw new HttpError(403, "EMAIL_NOT_VERIFIED", "Google hasn't verified this email address. Verify it with Google, or sign up with email and password.");
  }
  const email = normaliseEmail(parsed.data.email);
  return { sub: parsed.data.sub, email, name: parsed.data.name, authoritative: GMAIL.test(email) || parsed.data.hd !== undefined };
}

const tokenReply = z.object({
  id_token: z.string().min(1).optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

/**
 * The website's redirect sign-in (authorization code flow with PKCE, which Google calls its most
 * secure method). Our own button sends the person to Google; Google sends them back to the website
 * with a one-time `code`; the website passes it here with the PKCE `codeVerifier` it kept, the exact
 * `redirectUri` it used, and the `nonce` it put in the request. We swap the code for an ID token at
 * Google's token endpoint (with the client secret, server to server) and run the same checks as any
 * ID token, including the nonce. Google rejects a code that was already used, has expired, was made
 * for another redirect URI, or doesn't match the verifier.
 */
export async function exchangeGoogleCode(input: { code: string; codeVerifier: string; redirectUri: string; nonce: string }): Promise<GoogleIdentity> {
  if (clientIds.length === 0 || !webClientId || !clientSecret) throw unavailable();

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    client_id: webClientId,
    client_secret: clientSecret,
  });
  let res: Response;
  try {
    res = await postToGoogle(body);
  } catch (error) {
    console.error("google code exchange:", error instanceof Error ? error.message : error);
    throw unavailable();
  }
  const reply = tokenReply.safeParse(await res.json().catch(() => ({})));
  const googleError = reply.success ? reply.data.error : undefined;
  if (!res.ok || !reply.success || !reply.data.id_token) {
    // A bad, used or expired code (or wrong verifier/redirect URI) is the user's retry. A rejected
    // client id/secret is our configuration: log it and say the service is unavailable.
    if (googleError === "invalid_request") {
      // Also what Google says when our redirect URI isn't registered (a wrong SITE_URL in production):
      // log it, so a broken setup shows up in the logs instead of only as "Try again" for users.
      console.error("google code exchange: invalid_request:", reply.success ? (reply.data.error_description ?? "") : "");
    }
    if (googleError === "invalid_grant" || googleError === "invalid_request") {
      throw new HttpError(401, "INVALID_GOOGLE_CODE", "Google sign-in didn't work. Try again.");
    }
    console.error("google code exchange failed:", res.status, googleError ?? "no id_token");
    throw unavailable();
  }
  return verifyGoogleIdToken(reply.data.id_token, input.nonce);
}
