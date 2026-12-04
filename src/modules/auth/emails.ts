import { env } from "../../config/env.ts";
import { APP_NAME, buildEmail } from "../../lib/mailer.ts";

/**
 * The emails the auth flows send. No user-supplied text goes into them (not even the name), so
 * nothing can be injected into the HTML; links are our own address plus a base64url token.
 */
export const linkTo = (path: "/verify-email" | "/reset-password", token: string) => `${env.email.webAppUrl}${path}?token=${token}`;

export const verifyEmailMessage = (to: string, url: string) =>
  buildEmail(
    to,
    `Confirm your email for ${APP_NAME}`,
    [
      `Someone created a ${APP_NAME} account with this email address. If it was you, confirm it to finish setting up your account.`,
      "Only confirm if you created the account yourself: confirming tells us the account and its password are yours.",
      "The link works once and expires in 24 hours.",
    ],
    { label: "Yes, I created it", url },
    `If you didn't create a ${APP_NAME} account, don't press the button. Ignore this email, or reset the password to take the account over.`,
  );

/** `hasPassword: false`: a Google-only account, which this link lets set a first password. */
export const resetPasswordMessage = (to: string, url: string, hasPassword: boolean) =>
  buildEmail(
    to,
    hasPassword ? `Reset your ${APP_NAME} password` : `Set a password for ${APP_NAME}`,
    [
      hasPassword
        ? `Someone asked to reset the password for your ${APP_NAME} account. Choose a new one with the link below.`
        : `Someone asked to set a password for your ${APP_NAME} account, which signs in with Google. Choose one with the link below; Google sign-in keeps working too.`,
      "The link works once and expires in 30 minutes. Using it logs you out on every device.",
    ],
    { label: hasPassword ? "Reset password" : "Set password", url },
    "If you didn't ask for this, ignore this email: your password stays the same.",
  );

export const passwordChangedMessage = (to: string) =>
  buildEmail(
    to,
    `Your ${APP_NAME} password was changed`,
    [`The password for your ${APP_NAME} account was just changed, and every device was logged out.`],
    null,
    `If this wasn't you, reset your password straight away with "Forgot password" on the log-in page, and contact ${APP_NAME} support.`,
  );

export const googleConnectedMessage = (to: string) =>
  buildEmail(
    to,
    `Google sign-in was connected to your ${APP_NAME} account`,
    [`A Google account was just connected to your ${APP_NAME} account, so it can now be used to sign in.`],
    null,
    `If this wasn't you, change your password, sign out of all devices, and contact ${APP_NAME} support right away.`,
  );
