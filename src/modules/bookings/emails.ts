import { env } from "../../config/env.ts";
import { APP_NAME, buildEmail } from "../../lib/mailer.ts";

/**
 * Booking emails. The only user-written text in them is the listing title, and only while admins
 * have reviewed it: an owner can rename a listing at any time (it goes back to review), so callers
 * pass `reviewedTitle(item)`, which is null for an unreviewed title and the email names the booking
 * code instead. buildEmail escapes it. Names and reasons stay in the app, so nobody can put a
 * message of their own into an email we send to someone else.
 */
const bookingLink = (id: string) => ({ label: "Open the booking", url: `${env.email.webAppUrl}/bookings/${id}` });

type Mail = { to: string; id: string; code: string; title: string | null };

/** The title only if admins approved it as it reads now: live or paused listings. */
export const reviewedTitle = (item: { title: string; status: string }): string | null =>
  item.status === "live" || item.status === "paused" ? item.title : null;

/** For subjects: the title, or the booking code. */
const named = (m: Mail) => m.title ?? `booking ${m.code}`;
/** For sentences: the quoted title, or "the listing". */
const quoted = (m: Mail) => (m.title === null ? "the listing" : `"${m.title}"`);

const footer = "You get this email because you have a booking on the app.";

export const newRequestMessage = (m: Mail & { dates: string }) =>
  buildEmail(
    m.to,
    `New rental request for ${named(m)}`,
    [`Someone asked to rent ${quoted(m)} for ${m.dates} (booking ${m.code}).`, "Approve or reject it within 24 hours, or it expires."],
    bookingLink(m.id),
    footer,
  );

export const approvedMessage = (m: Mail) =>
  buildEmail(
    m.to,
    `Your request for ${named(m)} was approved`,
    [`The owner approved booking ${m.code} for ${quoted(m)}.`, "Pay within 30 minutes to confirm it; after that the dates are released."],
    bookingLink(m.id),
    footer,
  );

export const rejectedMessage = (m: Mail) =>
  buildEmail(
    m.to,
    `Your request for ${named(m)} was declined`,
    [`The owner declined booking ${m.code} for ${quoted(m)}. You haven't been charged.`, `Other listings on ${APP_NAME} may have the dates you need.`],
    bookingLink(m.id),
    footer,
  );

/** `why`: why it expired, in words for the renter. `mayHavePaid`: Checkout was opened, so a payment may still land. */
export const expiredMessage = (m: Mail & { why: string; mayHavePaid?: boolean }) =>
  buildEmail(
    m.to,
    `Your booking ${m.code} expired`,
    [`Booking ${m.code} for ${quoted(m)} expired: ${m.why} ${m.mayHavePaid ? "If a payment went through, it will be refunded to your payment method in full." : "You haven't been charged."}`],
    bookingLink(m.id),
    footer,
  );

/** `paid`: the renter had paid, so an owner cancellation refunds them in full. */
export const cancelledMessage = (m: Mail & { by: "renter" | "owner"; paid: boolean }) =>
  buildEmail(
    m.to,
    `Booking ${m.code} was cancelled`,
    [
      m.by === "renter"
        ? `The renter cancelled booking ${m.code} for ${quoted(m)}. The dates are free again.`
        : `The owner cancelled booking ${m.code} for ${quoted(m)}. ${m.paid ? "Everything you paid is being refunded to your payment method; banks usually take 5–7 working days." : "You haven't been charged."}`,
    ],
    bookingLink(m.id),
    footer,
  );

// ── Tracking: return, completion, disputes and reminders ──────────────────

/** `lateFee`: formatted, e.g. "₹750", or null when on time. */
export const returnedMessage = (m: Mail & { lateFee: string | null }) =>
  buildEmail(
    m.to,
    `The owner confirmed the return of ${named(m)}`,
    [
      `The owner confirmed they got ${quoted(m)} back (booking ${m.code}).`,
      m.lateFee === null
        ? "They have 48 hours to check its condition; then your deposit is refunded."
        : `It came back late, so a late fee of ${m.lateFee} comes out of your deposit. The rest is refunded once the owner has checked the condition, within 48 hours.`,
    ],
    bookingLink(m.id),
    footer,
  );

/** `refund`: the deposit coming back, formatted. */
export const completedMessage = (m: Mail & { refund: string }) =>
  buildEmail(
    m.to,
    `Booking ${m.code} is complete`,
    [
      `Booking ${m.code} for ${quoted(m)} is complete. ${m.refund} of your deposit is on its way back; banks usually take 5–7 working days.`,
      "Tell others how it went: rate the owner in the app.",
    ],
    bookingLink(m.id),
    footer,
  );

export const disputeOpenedMessage = (m: Mail & { by: "renter" | "owner" }) =>
  buildEmail(
    m.to,
    `A problem was reported on booking ${m.code}`,
    [
      `The ${m.by} reported a problem with booking ${m.code} for ${quoted(m)}. The deposit is held while GearLoop reviews it.`,
      "Add any photos you have in the app. We'll email you when it's decided.",
    ],
    bookingLink(m.id),
    footer,
  );

export const disputeResolvedMessage = (m: Mail & { ownerKeeps: string; refund: string }) =>
  buildEmail(
    m.to,
    `The problem on booking ${m.code} is decided`,
    [`GearLoop reviewed booking ${m.code} for ${quoted(m)}. The owner keeps ${m.ownerKeeps} of the deposit and ${m.refund} goes back to the renter.`],
    bookingLink(m.id),
    footer,
  );

export type ReminderKind = "pickup_tomorrow" | "return_24h" | "return_2h" | "overdue";

/** `when`: "16 Dec" for pickups, "8 pm on 19 Dec" for returns. */
export const reminderMessage = (m: Mail & { kind: ReminderKind; role: "renter" | "owner"; when: string }) => {
  const text: Record<ReminderKind, { subject: string; line: string }> = {
    pickup_tomorrow: {
      subject: `Pickup tomorrow: ${named(m)}`,
      line:
        m.role === "renter"
          ? `You pick up ${quoted(m)} tomorrow, ${m.when} (booking ${m.code}). Take a photo of it at the handover and confirm the pickup in the app.`
          : `The renter picks up ${quoted(m)} tomorrow, ${m.when} (booking ${m.code}). Take a photo of it at the handover and confirm the pickup in the app.`,
    },
    return_24h: { subject: `Return ${named(m)} by ${m.when}`, line: `Booking ${m.code} ends tomorrow: return ${quoted(m)} by ${m.when}. Returning late costs 1.5 times the day rate for each extra day, from your deposit.` },
    return_2h: { subject: `2 hours left: return ${named(m)}`, line: `Return ${quoted(m)} by ${m.when} (booking ${m.code}). Take a photo when you hand it back.` },
    overdue: {
      subject: `Booking ${m.code} is overdue`,
      line:
        m.role === "renter"
          ? `${m.title === null ? "The item" : quoted(m)} was due back by ${m.when} (booking ${m.code}). Return it now: a late fee of 1.5 times the day rate is added for each extra day or part day.`
          : `${m.title === null ? "Your item" : quoted(m)} was due back by ${m.when} (booking ${m.code}) and the return isn't confirmed yet. Confirm it in the app as soon as you get it back.`,
    },
  };
  return buildEmail(m.to, text[m.kind].subject, [text[m.kind].line], bookingLink(m.id), footer);
};
