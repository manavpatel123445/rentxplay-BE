import { env } from "../../config/env.ts";
import { APP_NAME, buildEmail } from "../../lib/mailer.ts";

/**
 * Booking emails. The only user-written text in them is the listing title, which admins review
 * before it goes live (buildEmail escapes it). Names and reasons stay in the app, so nobody can
 * put a message of their own into an email we send to someone else.
 */
const bookingLink = (id: string) => ({ label: "Open the booking", url: `${env.email.webAppUrl}/bookings/${id}` });

type Mail = { to: string; id: string; code: string; title: string };

const footer = "You get this email because you have a booking on the app.";

export const newRequestMessage = (m: Mail & { dates: string }) =>
  buildEmail(
    m.to,
    `New rental request for ${m.title}`,
    [`Someone asked to rent "${m.title}" for ${m.dates} (booking ${m.code}).`, "Approve or reject it within 24 hours, or it expires."],
    bookingLink(m.id),
    footer,
  );

export const approvedMessage = (m: Mail) =>
  buildEmail(
    m.to,
    `Your request for ${m.title} was approved`,
    [`The owner approved booking ${m.code} for "${m.title}".`, "Pay within 30 minutes to confirm it; after that the dates are released."],
    bookingLink(m.id),
    footer,
  );

export const rejectedMessage = (m: Mail) =>
  buildEmail(
    m.to,
    `Your request for ${m.title} was declined`,
    [`The owner declined booking ${m.code} for "${m.title}". You haven't been charged.`, `Other listings on ${APP_NAME} may have the dates you need.`],
    bookingLink(m.id),
    footer,
  );

/** `why`: why it expired, in words for the renter. */
export const expiredMessage = (m: Mail & { why: string }) =>
  buildEmail(m.to, `Your booking ${m.code} expired`, [`Booking ${m.code} for "${m.title}" expired: ${m.why} You haven't been charged.`], bookingLink(m.id), footer);

export const cancelledMessage = (m: Mail & { by: "renter" | "owner" }) =>
  buildEmail(
    m.to,
    `Booking ${m.code} was cancelled`,
    [
      m.by === "renter"
        ? `The renter cancelled booking ${m.code} for "${m.title}". The dates are free again.`
        : `The owner cancelled booking ${m.code} for "${m.title}". You haven't been charged.`,
    ],
    bookingLink(m.id),
    footer,
  );
