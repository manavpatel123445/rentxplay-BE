import { env } from "../../config/env.ts";
import type { Email } from "../../lib/mailer.ts";

/**
 * The emails the auth flows send. No user-supplied text goes into them (not even the name), so
 * nothing can be injected into the HTML; links are our own address plus a base64url token.
 */
const APP = "GearLoop";

const escapeHtml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export const linkTo = (path: "/verify-email" | "/reset-password", token: string) => `${env.email.webAppUrl}${path}?token=${token}`;

function email(to: string, subject: string, lines: string[], button: { label: string; url: string } | null, footer: string): Email {
  const text = [...lines, ...(button ? [`${button.label}: ${button.url}`] : []), footer, `— ${APP}`].join("\n\n");
  const paragraphs = lines.map((line) => `<p style="margin:0 0 16px">${escapeHtml(line)}</p>`).join("");
  const cta = button
    ? `<p style="margin:24px 0"><a href="${escapeHtml(button.url)}" style="background:#111;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block">${escapeHtml(button.label)}</a></p>` +
      `<p style="margin:0 0 16px;font-size:13px;color:#555">Or paste this link into your browser:<br><span style="word-break:break-all">${escapeHtml(button.url)}</span></p>`
    : "";
  const html =
    `<!doctype html><html><body style="margin:0;padding:24px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#111">` +
    `<div style="max-width:520px;margin:0 auto"><p style="font-weight:700;font-size:18px;margin:0 0 24px">${APP}</p>` +
    `${paragraphs}${cta}<p style="margin:24px 0 0;font-size:13px;color:#555">${escapeHtml(footer)}</p></div></body></html>`;
  return { to, subject, text, html };
}

export const verifyEmailMessage = (to: string, url: string) =>
  email(
    to,
    `Confirm your email for ${APP}`,
    [
      `Someone created a ${APP} account with this email address. If it was you, confirm it to finish setting up your account.`,
      "Only confirm if you created the account yourself: confirming tells us the account and its password are yours.",
      "The link works once and expires in 24 hours.",
    ],
    { label: "Yes, I created it", url },
    `If you didn't create a ${APP} account, don't press the button. Ignore this email, or reset the password to take the account over.`,
  );

/** `hasPassword: false`: a Google-only account, which this link lets set a first password. */
export const resetPasswordMessage = (to: string, url: string, hasPassword: boolean) =>
  email(
    to,
    hasPassword ? `Reset your ${APP} password` : `Set a password for ${APP}`,
    [
      hasPassword
        ? `Someone asked to reset the password for your ${APP} account. Choose a new one with the link below.`
        : `Someone asked to set a password for your ${APP} account, which signs in with Google. Choose one with the link below; Google sign-in keeps working too.`,
      "The link works once and expires in 30 minutes. Using it logs you out on every device.",
    ],
    { label: hasPassword ? "Reset password" : "Set password", url },
    "If you didn't ask for this, ignore this email: your password stays the same.",
  );

export const passwordChangedMessage = (to: string) =>
  email(
    to,
    `Your ${APP} password was changed`,
    [`The password for your ${APP} account was just changed, and every device was logged out.`],
    null,
    `If this wasn't you, reset your password straight away with "Forgot password" on the log-in page, and contact ${APP} support.`,
  );
