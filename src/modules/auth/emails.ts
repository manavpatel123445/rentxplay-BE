import { env } from "../../config/env.ts";
import { APP_NAME, buildEmail } from "../../lib/mailer.ts";

/**
 * The emails the auth flows send. No user-supplied text goes into them (not even the name), so
 * nothing can be injected into the HTML; links are our own address plus a base64url token.
 */
export const linkTo = (path: "/verify-email" | "/reset-password" | "/finish-signup", token: string) =>
  `${env.email.webAppUrl}${path}?token=${token}`;
/** A plain page on the website, no token. */
export const pageUrl = (path: "/login" | "/forgot-password") => `${env.email.webAppUrl}${path}`;

export const finishSignupMessage = (to: string, url: string) =>
  buildEmail(
    to,
    `Finish signing up for ${APP_NAME}`,
    [
      `Someone started a ${APP_NAME} account with this email address. If it was you, open the link and enter the password you chose to finish.`,
      "The link works once and expires in 24 hours.",
    ],
    { label: "Finish signing up", url },
    `If you didn't sign up, ignore this email: no account is made without the password.`,
  );

/** Sign-up with an address that already has an account: tell the owner, change nothing. */
export const accountExistsMessage = (to: string) =>
  buildEmail(
    to,
    `You already have a ${APP_NAME} account`,
    [
      `Someone tried to sign up for ${APP_NAME} with this email address, but it already has an account, so nothing new was made.`,
      `If it was you, log in instead. Forgot your password? Reset it here: ${pageUrl("/forgot-password")}`,
    ],
    { label: "Log in", url: pageUrl("/login") },
    "If it wasn't you, ignore this email: nothing changed on your account.",
  );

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
        : `Someone asked to set a password for your ${APP_NAME} account, which signs in with Google. Choose one with the link below. Setting it disconnects Google: Gmail and Google Workspace addresses reconnect at your next Google sign-in; other addresses log in with the new password and connect Google again from your account page.`,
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
