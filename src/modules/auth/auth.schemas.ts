import { z } from "zod";

/**
 * Same rules and messages as the web app (rentxplay-FE src/lib/auth/validate.ts), so a form can
 * show API errors as they come. Sign-up and log-in take only email and password; name and phone
 * are added later (PATCH /me, POST /me/phone).
 */

// Linear: dots are outside the repeated character classes, so there is only one way to match.
// (The earlier /^[^\s@]+@[^\s@]+\.[^\s@]+$/ backtracked quadratically on "a@....@".)
const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
/** RFC 5321's limit for a whole address. */
const EMAIL_MAX = 254;
export const PASSWORD_MIN = 8;
/** bcrypt only reads the first 72 bytes. */
export const PASSWORD_MAX = 72;

/**
 * Trimmed, Unicode-normalised (NFKC: "ａ" and "a" are one letter) and lower-cased, so one address
 * written different ways is always the same account. Use for every email the API receives.
 */
export const normaliseEmail = (value: string) => value.trim().normalize("NFKC").toLowerCase();

const email = z
  .string({ error: "Enter your email address." })
  .transform(normaliseEmail)
  .pipe(
    z
      .string()
      .min(1, "Enter your email address.")
      .max(EMAIL_MAX, `Use an email address of ${EMAIL_MAX} characters or fewer.`)
      .regex(EMAIL, "Enter an email like name@example.com."),
  );

/** One message per problem, checked in the same order as the web form. */
const newPassword = z.string({ error: "Enter a password." }).superRefine((value, ctx) => {
  const message = !value
    ? "Enter a password."
    : value.length < PASSWORD_MIN
      ? `Use at least ${PASSWORD_MIN} characters.`
      : new TextEncoder().encode(value).length > PASSWORD_MAX
        ? `Use ${PASSWORD_MAX} characters or fewer.`
        : !/[a-z]/i.test(value) || !/\d/.test(value)
          ? "Use at least one letter and one number."
          : null;
  if (message) ctx.addIssue({ code: "custom", message });
});

/** "web" gets the refresh token as an httpOnly cookie; "mobile" (Flutter app) gets it in the body. */
const client = z.enum(["web", "mobile"]).default("web");

export const signupSchema = z.object({ email, password: newPassword, client });

/** Sign-up and reset never accept more, so a longer one can't be anyone's password. */
const tooLong = (value: string) => new TextEncoder().encode(value).length > PASSWORD_MAX;

export const loginSchema = z.object({
  email,
  password: z
    .string({ error: "Enter your password." })
    .min(1, "Enter your password.")
    // Refused before any lookup, with the wrong-password wording, so it says nothing about the account.
    .refine((value) => !tooLong(value), "That email and password don't match."),
  client,
});

/** The password chosen at sign-up, typed again with the emailed link. */
export const NOT_THE_SIGNUP_PASSWORD = "That isn't the password you chose when you signed up.";
const signupPassword = z
  .string({ error: "Enter the password you chose." })
  .min(1, "Enter the password you chose.")
  .refine((value) => !tooLong(value), NOT_THE_SIGNUP_PASSWORD);

export const refreshSchema = z.object({
  /** Mobile clients send it here; web clients use the cookie. */
  refreshToken: z.string().min(1).optional(),
  client,
});

/** The ID token the web or app got from Google Sign-In. */
export const googleSchema = z.object({
  idToken: z.string({ error: "Sign in with Google again." }).min(1, "Sign in with Google again.").max(4096, "Sign in with Google again."),
  /** The random value the website gave Google Sign-In; must match the token's `nonce` claim. */
  nonce: z.string().min(16, "Sign in with Google again.").max(128, "Sign in with Google again.").optional(),
  client,
});

/** The website's redirect sign-in: Google's one-time code plus what the website kept for it. */
export const googleCodeSchema = z.object({
  code: z.string({ error: "Sign in with Google again." }).min(1, "Sign in with Google again.").max(2048, "Sign in with Google again."),
  /** PKCE verifier (RFC 7636: 43–128 unreserved characters). */
  codeVerifier: z.string({ error: "Sign in with Google again." }).regex(/^[A-Za-z0-9._~-]{43,128}$/, "Sign in with Google again."),
  /** The exact redirect URI the website sent to Google; Google checks they match. */
  redirectUri: z.url({ error: "Sign in with Google again." }).max(2048, "Sign in with Google again."),
  nonce: z.string({ error: "Sign in with Google again." }).min(16, "Sign in with Google again.").max(128, "Sign in with Google again."),
  client,
});

/** POST /me/google/code: the same, without `client` (no new session is made). */
export const googleCodeLinkSchema = googleCodeSchema.omit({ client: true });

/** POST /me/google: the same token and nonce, without `client` (no new session is made). */
export const googleLinkSchema = googleSchema.omit({ client: true });

/** A token from an emailed link: 32 random bytes, base64url. */
const LINK_MESSAGE = "This link is incomplete. Open it again from the email.";
const linkToken = z.string({ error: LINK_MESSAGE }).regex(/^[A-Za-z0-9_-]{43}$/, LINK_MESSAGE);

export const verifyEmailSchema = z.object({ token: linkToken });
/** POST /auth/signup/confirm: the link's token and the password chosen at sign-up. */
export const confirmSignupSchema = z.object({ token: linkToken, password: signupPassword, client });
export const forgotPasswordSchema = z.object({ email });
export const resetPasswordSchema = z.object({ token: linkToken, password: newPassword });

export type SignupInput = z.output<typeof signupSchema>;
export type LoginInput = z.output<typeof loginSchema>;
export type ResetPasswordInput = z.output<typeof resetPasswordSchema>;
export type ConfirmSignupInput = z.output<typeof confirmSignupSchema>;
