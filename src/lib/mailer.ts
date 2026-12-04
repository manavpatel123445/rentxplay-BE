import nodemailer from "nodemailer";
import { env } from "../config/env.ts";

export type Email = { to: string; subject: string; text: string; html: string };
type Transport = (email: Email) => Promise<void>;

/** Resend's HTTP API (https://resend.com/docs/api-reference/emails/send-email). */
function resend(apiKey: string): Transport {
  return async (email) => {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from: env.email.from, to: [email.to], subject: email.subject, text: email.text, html: email.html }),
      signal: AbortSignal.timeout(10_000),
    });
    // Resend's error body names the problem (bad key, unverified domain); it never contains our links.
    if (!res.ok) throw new Error(`Resend answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  };
}

/** Any SMTP server: Gmail (App Password), Mailjet, SMTP2GO, or Mailpit locally. Port 465 is TLS from the start. */
function smtp(server: NonNullable<typeof env.email.smtp>): Transport {
  const mailer = nodemailer.createTransport({
    host: server.host,
    port: server.port,
    secure: server.port === 465,
    // Other ports start in plain text and upgrade with STARTTLS: insist on it, so a server (or anyone
    // in between) that doesn't offer it can't get the password in clear. Local catchers have no TLS.
    requireTLS: server.port !== 465 && !["localhost", "127.0.0.1", "::1"].includes(server.host.toLowerCase()),
    ...(server.user && { auth: { user: server.user, pass: server.pass } }),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  return async (email) => {
    await mailer.sendMail({ from: env.email.from, to: email.to, subject: email.subject, text: email.text, html: email.html });
  };
}

/** Local development without an email service: the email, links included, goes to the console. */
const printToConsole: Transport = (email) => {
  console.log(`\n[email] to ${email.to}: ${email.subject}\n${email.text}\n`);
  return Promise.resolve();
};

/** Emails "sent" while Jest runs, oldest first. Tests never send real email, whatever .env says. */
export const testOutbox: Email[] = [];
const keepForTests: Transport = (email) => {
  testOutbox.push(email);
  return Promise.resolve();
};

/** Tests → outbox; SMTP_HOST → SMTP; RESEND_API_KEY → Resend; nothing → console. */
function pickTransport(): Transport {
  if (process.env.JEST_WORKER_ID !== undefined) return keepForTests;
  if (env.email.smtp) return smtp(env.email.smtp);
  if (env.email.resendApiKey) return resend(env.email.resendApiKey);
  return printToConsole;
}

const transport = pickTransport();

export function sendEmail(email: Email): Promise<void> {
  return transport(email);
}
