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

const transport: Transport =
  process.env.JEST_WORKER_ID !== undefined ? keepForTests : env.email.resendApiKey ? resend(env.email.resendApiKey) : printToConsole;

export function sendEmail(email: Email): Promise<void> {
  return transport(email);
}
