/**
 * After payment: handover photos (FR-23), pickup, return with the late fee, completion with the
 * deposit refund, disputes (FR-25), reviews (FR-24) and reminder emails (FR-28).
 *
 * paid → picked_up (either side, from the pickup day, with a pickup photo)
 *      → returned (owner; the late fee is set and the owner's held payout released)
 *      → completed (owner says the condition is fine, or nobody disputes for 48 hours: the deposit
 *        less any late fee goes back) or disputed (either side within 48 hours; an admin splits
 *        the deposit and completes it).
 * Every status change writes a BookingEvent, like the rest of the flow (actor null = the system).
 */
import { Prisma } from "../../generated/prisma/client.ts";
import type { BookingStatus } from "../../generated/prisma/enums.ts";
import { prisma } from "../../lib/db.ts";
import { addDays, fromDbDate, todayInKolkata } from "../../lib/dates.ts";
import { HttpError } from "../../lib/http-error.ts";
import { isUuid } from "../../lib/validate.ts";
import { releaseOwnerPayout, settleDeposit } from "../payments/payments.service.ts";
import { createHandoverPhotoUploads, isOwnHandoverKey } from "../uploads/uploads.service.ts";
import {
  bookingNotFound,
  expireStaleBookings,
  getBooking,
  invalidTransition,
  type Locked,
  lockBooking,
  mailOf,
  moveTo,
  notify,
  ownerOnly,
} from "./bookings.service.ts";
import {
  completedMessage,
  disputeOpenedMessage,
  disputeResolvedMessage,
  type ReminderKind,
  reminderMessage,
  returnedMessage,
  reviewedTitle,
} from "./emails.ts";
import type { DisputeInput, HandoverPhotosInput, HandoverUploadInput, ResolveDisputeInput, ReviewInput } from "./tracking.schemas.ts";
import {
  disputeClosesAt,
  effectiveReturnTime,
  returnPhotoCountsFrom,
  lateFeeOf,
  pickupWindow,
  REVIEW_DAYS,
  returnByLabel,
  returnDueAt,
  reviewsCloseAt,
  type Role,
} from "./tracking-rules.ts";

const HOUR_MS = 3_600_000;
/** Photos one person may add per booking and stage. */
export const MAX_PHOTOS_PER_STAGE = 12;

const rupees = (paise: number) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: paise % 100 === 0 ? 0 : 2 }).format(paise / 100);
const shortDay = (day: string) => new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));

const roleIn = (booking: { renterId: string }, userId: string): Role => (booking.renterId === userId ? "renter" : "owner");

/** Runs `work` on the locked booking after the usual expiry sweep; 404 for anyone not on it. */
async function withBooking<T>(id: string, userId: string, work: (tx: Prisma.TransactionClient, booking: Locked) => Promise<T>): Promise<T> {
  if (!isUuid(id)) throw bookingNotFound();
  await expireStaleBookings({ id });
  return prisma.$transaction(async (tx) => work(tx, await lockBooking(tx, id, userId)));
}

// ── Photos ────────────────────────────────────────────────────────────────

/** Why photos for `stage` can't be added now, or null if they can. */
function photoBlock(booking: Locked, stage: "pickup" | "return", now: Date): string | null {
  const today = todayInKolkata(now);
  if (stage === "pickup") {
    if (booking.status === "picked_up") return null;
    if (booking.status !== "paid") return "Pickup photos can be added only around the pickup.";
    const window = pickupWindow(fromDbDate(booking.startDate), fromDbDate(booking.endDate), today);
    return window === "open" ? null : window === "early" ? `You can add pickup photos from ${shortDay(fromDbDate(booking.startDate))}.` : "The pickup day has passed.";
  }
  if (booking.status === "picked_up" || booking.status === "disputed") return null;
  if (booking.status === "returned" && booking.returnedAt !== null && now < disputeClosesAt(booking.returnedAt)) return null;
  return "Return photos can be added from the pickup until 48 hours after the return.";
}

function assertPhotosOpen(booking: Locked, stage: "pickup" | "return", now: Date) {
  const block = photoBlock(booking, stage, now);
  if (block !== null) throw new HttpError(409, "PHOTOS_CLOSED", block);
}

/** POST /bookings/:id/photos/uploads: signed URLs to upload pickup or return photos to. */
export async function createHandoverUploads(id: string, userId: string, input: HandoverUploadInput) {
  await withBooking(id, userId, (_tx, booking) => {
    assertPhotosOpen(booking, input.stage, new Date());
    return Promise.resolve();
  });
  return createHandoverPhotoUploads(id, userId, input);
}

/**
 * POST /bookings/:id/photos: records uploaded photos. The API sets the time (takenAt), so neither
 * side can backdate one. Keys must be this user's uploads for this booking.
 */
export async function addHandoverPhotos(id: string, userId: string, input: HandoverPhotosInput) {
  const keys = [...new Set(input.keys)];
  const bad = keys.filter((key) => !isOwnHandoverKey(id, userId, key));
  if (bad.length > 0) throw new HttpError(400, "VALIDATION_FAILED", "Some photos weren't uploaded for this booking.", { keys: "Upload the photos first, then send their keys." });
  await withBooking(id, userId, async (tx, booking) => {
    assertPhotosOpen(booking, input.stage, new Date());
    const existing = await tx.handoverPhoto.findMany({ where: { bookingId: id, uploadedBy: userId, stage: input.stage }, select: { s3Key: true } });
    const fresh = keys.filter((key) => !existing.some((photo) => photo.s3Key === key));
    if (existing.length + fresh.length > MAX_PHOTOS_PER_STAGE) {
      throw new HttpError(409, "TOO_MANY_PHOTOS", `Add at most ${MAX_PHOTOS_PER_STAGE} ${input.stage} photos.`);
    }
    if (fresh.length > 0) await tx.handoverPhoto.createMany({ data: fresh.map((s3Key) => ({ bookingId: id, uploadedBy: userId, stage: input.stage, s3Key })) });
  });
  return getBooking(id, userId);
}

// ── Pickup and return ─────────────────────────────────────────────────────

/** POST /bookings/:id/pickup: either side, from the pickup day, once someone added a pickup photo. */
export async function confirmPickup(id: string, userId: string) {
  await withBooking(id, userId, async (tx, booking) => {
    if (booking.status !== "paid") throw invalidTransition(booking.status, "confirm the pickup of");
    const start = fromDbDate(booking.startDate);
    const window = pickupWindow(start, fromDbDate(booking.endDate), todayInKolkata());
    if (window === "early") throw new HttpError(409, "PICKUP_NOT_OPEN", `You can confirm the pickup from ${shortDay(start)}.`);
    if (window === "passed") throw new HttpError(409, "PICKUP_WINDOW_PASSED", "The rental dates have passed. Contact support.");
    if ((await tx.handoverPhoto.count({ where: { bookingId: id, stage: "pickup" } })) === 0) {
      throw new HttpError(409, "PICKUP_PHOTO_REQUIRED", "Add at least one photo of the item at the handover first.");
    }
    await moveTo(tx, booking, "picked_up", userId, { pickedUpAt: new Date() });
  });
  return getBooking(id, userId);
}

/**
 * POST /bookings/:id/return: the owner has the item back. The late fee (1.5 × the day rate per
 * extra day or part day after the due time) is fixed now and later comes out of the deposit; the
 * renter's first return photo from the return day on counts as the return time if it came before
 * this confirmation.
 * Then the owner's held payout is released.
 */
export async function confirmReturn(id: string, ownerId: string) {
  const { booking, lateFeePaise } = await withBooking(id, ownerId, async (tx, locked) => {
    if (locked.ownerId !== ownerId) throw ownerOnly("confirm the return of", "booking");
    if (locked.status !== "picked_up") throw invalidTransition(locked.status, "confirm the return of");
    const now = new Date();
    const firstRenterPhoto = await tx.handoverPhoto.findFirst({
      where: { bookingId: id, stage: "return", uploadedBy: locked.renterId, takenAt: { gte: returnPhotoCountsFrom(fromDbDate(locked.endDate), locked.pickedUpAt) } },
      orderBy: { takenAt: "asc" },
      select: { takenAt: true },
    });
    const fee = lateFeeOf(locked.ratePaise, returnDueAt(fromDbDate(locked.endDate)), effectiveReturnTime(now, firstRenterPhoto?.takenAt ?? null));
    const note = fee.lateDays > 0 ? `${fee.lateDays} day${fee.lateDays === 1 ? "" : "s"} late: ${rupees(fee.lateFeePaise)} late fee` : null;
    await moveTo(tx, locked, "returned", ownerId, { returnedAt: now, lateFeePaise: fee.lateFeePaise }, note);
    return { booking: locked, lateFeePaise: fee.lateFeePaise };
  });
  await releaseOwnerPayout(id);
  notify(returnedMessage({ ...mailOf(booking, booking.renter.email), lateFee: lateFeePaise > 0 ? rupees(Math.min(lateFeePaise, booking.depositPaise)) : null }));
  return getBooking(id, ownerId);
}

// ── Completion and disputes ───────────────────────────────────────────────

/** Settles the deposit (the owner keeps any late fee) and emails the renter what comes back. */
async function settleAndTell(booking: Locked) {
  const split = await settleDeposit(booking.id);
  notify(completedMessage({ ...mailOf(booking, booking.renter.email), refund: rupees(split.refundPaise) }));
}

/** POST /bookings/:id/complete: the owner checked the item and it's fine. */
export async function completeBooking(id: string, ownerId: string) {
  const booking = await withBooking(id, ownerId, async (tx, locked) => {
    if (locked.ownerId !== ownerId) throw ownerOnly("confirm the condition of", "booking");
    if (locked.status === "disputed") throw new HttpError(409, "DISPUTE_OPEN", "A problem is being reviewed on this booking. GearLoop will settle it.");
    if (locked.status !== "returned") throw invalidTransition(locked.status, "complete");
    await moveTo(tx, locked, "completed", ownerId, { completedAt: new Date() }, "condition confirmed");
    return locked;
  });
  await settleAndTell(booking);
  return getBooking(id, ownerId);
}

/**
 * POST /bookings/:id/dispute: either side reports a problem within 48 hours of the return. The
 * owner says how much of the deposit they ask to keep; the deposit is held until an admin decides.
 */
export async function openDispute(id: string, userId: string, input: DisputeInput) {
  const { booking, role } = await withBooking(id, userId, async (tx, locked) => {
    const role = roleIn(locked, userId);
    if (locked.status !== "returned") throw invalidTransition(locked.status, "report a problem on");
    if (locked.returnedAt === null || new Date() >= disputeClosesAt(locked.returnedAt)) {
      throw new HttpError(409, "DISPUTE_WINDOW_CLOSED", "Problems can be reported only within 48 hours of the return.");
    }
    let claimPaise = 0;
    if (role === "owner") {
      if (input.claimPaise === undefined || input.claimPaise < 1) {
        throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", { claimPaise: "Say how much of the deposit you ask to keep." });
      }
      if (input.claimPaise > locked.depositPaise) {
        throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", { claimPaise: `Ask for at most the deposit, ${rupees(locked.depositPaise)}.` });
      }
      claimPaise = input.claimPaise;
    }
    await tx.dispute.create({ data: { bookingId: id, openedBy: userId, reason: input.reason, claimPaise } });
    await moveTo(tx, locked, "disputed", userId, {}, "problem reported");
    return { booking: locked, role };
  });
  const otherEmail = role === "renter" ? booking.owner.email : booking.renter.email;
  notify(disputeOpenedMessage({ ...mailOf(booking, otherEmail), by: role }));
  return getBooking(id, userId);
}

/**
 * POST /admin/bookings/:id/dispute/resolve: an admin decides how much of the deposit the owner
 * keeps (clamped to the deposit); the rest goes back to the renter and the booking completes.
 */
export async function resolveDispute(id: string, adminId: string, input: ResolveDisputeInput) {
  if (!isUuid(id)) throw bookingNotFound();
  const booking = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM bookings WHERE id = ${id}::uuid FOR UPDATE`;
    const locked = await tx.booking.findUnique({
      where: { id },
      select: { id: true, code: true, status: true, item: { select: { title: true, status: true } }, renter: { select: { email: true } }, owner: { select: { email: true } } },
    });
    if (!locked) throw bookingNotFound();
    if (locked.status !== "disputed") throw new HttpError(409, "INVALID_TRANSITION", "This booking has no open dispute.");
    const now = new Date();
    await tx.dispute.update({
      where: { bookingId: id },
      data: { status: "resolved", resolvedBy: adminId, ownerKeepsPaise: input.ownerKeepsPaise, resolutionNote: input.note ?? null, resolvedAt: now },
    });
    await tx.booking.update({ where: { id }, data: { status: "completed", completedAt: now } });
    await tx.bookingEvent.create({ data: { bookingId: id, actorId: adminId, fromStatus: "disputed", toStatus: "completed", note: "dispute decided" } });
    return locked;
  });
  const split = await settleDeposit(id, { ownerKeepsPaise: input.ownerKeepsPaise, ...(input.note !== undefined && { note: input.note }) });
  const amounts = { ownerKeeps: rupees(split.claimPaise), refund: rupees(split.refundPaise) };
  const mail = (to: string) => ({ to, id, code: booking.code, title: reviewedTitle(booking.item), ...amounts });
  notify(disputeResolvedMessage(mail(booking.renter.email)));
  notify(disputeResolvedMessage(mail(booking.owner.email)));
  return { id, status: "completed" as BookingStatus, ...split };
}

// ── Reviews ───────────────────────────────────────────────────────────────

const isUniqueViolation = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

/** Average to one decimal (the column is DECIMAL(2,1)), or null with no reviews. */
const averageOf = (avg: number | null) => (avg === null ? null : Math.round(avg * 10) / 10);

/**
 * POST /bookings/:id/reviews: once completed, each side rates the other once (1–5 stars and text),
 * within 14 days.
 * The renter's review is also about the item, so it counts toward the item's rating.
 */
export async function reviewBooking(id: string, userId: string, input: ReviewInput) {
  try {
    await withBooking(id, userId, async (tx, booking) => {
      if (booking.status !== "completed") throw invalidTransition(booking.status, "review");
      const { completedAt } = await tx.booking.findUniqueOrThrow({ where: { id }, select: { completedAt: true } });
      if (completedAt !== null && new Date() >= reviewsCloseAt(completedAt)) {
        throw new HttpError(422, "REVIEW_WINDOW_CLOSED", `Reviews can be written for ${REVIEW_DAYS} days after the rental.`);
      }
      const role = roleIn(booking, userId);
      const subjectId = role === "renter" ? booking.ownerId : booking.renterId;
      const itemId = role === "renter" ? booking.itemId : null;
      await tx.review.create({ data: { bookingId: id, authorId: userId, subjectId, itemId, rating: input.rating, text: input.text ?? null } });

      const person = await tx.review.aggregate({ where: { subjectId }, _avg: { rating: true }, _count: true });
      await tx.user.update({ where: { id: subjectId }, data: { ratingAvg: averageOf(person._avg.rating), ratingCount: person._count } });
      if (itemId !== null) {
        const item = await tx.review.aggregate({ where: { itemId }, _avg: { rating: true }, _count: true });
        await tx.item.update({ where: { id: itemId }, data: { ratingAvg: averageOf(item._avg.rating), ratingCount: item._count } });
      }
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, "ALREADY_REVIEWED", "You've already reviewed this booking.");
    throw error;
  }
  return getBooking(id, userId);
}

// ── Sweeps: reminders and automatic completion ────────────────────────────

/** Claims a reminder for a booking: true only for the first sweep that asks. */
async function claimReminder(bookingId: string, kind: ReminderKind) {
  const { count } = await prisma.bookingReminder.createMany({ data: [{ bookingId, kind }], skipDuplicates: true });
  return count === 1;
}

/** Pickup reminders go out from this hour (India time) on the day before. */
const PICKUP_REMINDER_HOUR = 9;
const kolkataHour = (now: Date) => new Date(now.getTime() + 5.5 * HOUR_MS).getUTCHours();

const reminderSelect = {
  id: true,
  code: true,
  startDate: true,
  endDate: true,
  pickedUpAt: true,
  item: { select: { title: true, status: true } },
  renter: { select: { email: true } },
  owner: { select: { email: true } },
  reminders: { select: { kind: true } },
} satisfies Prisma.BookingSelect;

/**
 * Emails due reminders (FR-28): the day before pickup (both sides), 24 hours and 2 hours before
 * the return is due (renter), and once when it's overdue (both). Each goes out once per booking.
 */
export async function sendDueReminders(now = new Date(), scope: Prisma.BookingWhereInput = {}): Promise<number> {
  const today = todayInKolkata(now);
  const tomorrow = addDays(today, 1);
  let sent = 0;

  if (kolkataHour(now) >= PICKUP_REMINDER_HOUR) {
    const pickups = await prisma.booking.findMany({
      where: { AND: [scope, { status: "paid", startDate: new Date(`${tomorrow}T00:00:00Z`), reminders: { none: { kind: "pickup_tomorrow" } } }] },
      select: reminderSelect,
      take: 200,
    });
    for (const booking of pickups) {
      if (!(await claimReminder(booking.id, "pickup_tomorrow"))) continue;
      const base = { id: booking.id, code: booking.code, title: reviewedTitle(booking.item), kind: "pickup_tomorrow" as const, when: shortDay(tomorrow) };
      notify(reminderMessage({ ...base, to: booking.renter.email, role: "renter" }));
      notify(reminderMessage({ ...base, to: booking.owner.email, role: "owner" }));
      sent += 1;
    }
  }

  const out = await prisma.booking.findMany({
    where: { AND: [scope, { status: "picked_up", endDate: { lte: new Date(`${tomorrow}T00:00:00Z`) }, reminders: { none: { kind: "overdue" } } }] },
    select: reminderSelect,
    take: 500,
  });
  for (const booking of out) {
    const endDay = fromDbDate(booking.endDate);
    const due = returnDueAt(endDay);
    const left = due.getTime() - now.getTime();
    const had = (kind: ReminderKind) => booking.reminders.some((reminder) => reminder.kind === kind);
    let kind: ReminderKind | null = null;
    if (left <= 0) kind = "overdue";
    else if (left <= 2 * HOUR_MS) kind = had("return_2h") ? null : "return_2h";
    // Not when the pickup itself was inside the last day: the renter has just seen the due time.
    else if (left <= 24 * HOUR_MS && !(booking.pickedUpAt && due.getTime() - booking.pickedUpAt.getTime() <= 24 * HOUR_MS)) kind = had("return_24h") ? null : "return_24h";
    if (kind === null || !(await claimReminder(booking.id, kind))) continue;
    const base = { id: booking.id, code: booking.code, title: reviewedTitle(booking.item), kind, when: returnByLabel(endDay) };
    notify(reminderMessage({ ...base, to: booking.renter.email, role: "renter" }));
    if (kind === "overdue") notify(reminderMessage({ ...base, to: booking.owner.email, role: "owner" }));
    sent += 1;
  }
  return sent;
}

/**
 * Returns nobody disputed within 48 hours complete on their own: the deposit less any late fee
 * goes back (PRD: "automatic after 48 hours if the owner does not respond and no dispute is open").
 */
export async function completeUndisputedReturns(now = new Date(), scope: Prisma.BookingWhereInput = {}): Promise<number> {
  const due = await prisma.booking.findMany({
    where: { AND: [scope, { status: "returned", returnedAt: { lte: new Date(now.getTime() - 48 * HOUR_MS) }, dispute: { is: null } }] },
    select: { id: true, ownerId: true },
    take: 100,
  });
  let completed = 0;
  for (const { id, ownerId } of due) {
    const booking = await prisma.$transaction(async (tx) => {
      const locked = await lockBooking(tx, id, ownerId);
      if (locked.status !== "returned" || locked.returnedAt === null || now < disputeClosesAt(locked.returnedAt)) return null;
      await moveTo(tx, locked, "completed", null, { completedAt: now }, "no problem reported in 48 hours");
      return locked;
    });
    if (booking === null) continue;
    await settleAndTell(booking);
    completed += 1;
  }
  return completed;
}

/**
 * Repairs money steps a crash may have cut short: a returned booking whose payout is still held,
 * or a completed one whose deposit was never settled. Both helpers are safe to call again.
 */
async function finishInterruptedSettlements(now: Date, scope: Prisma.BookingWhereInput) {
  const week = new Date(now.getTime() - 7 * 24 * HOUR_MS);
  const held = await prisma.booking.findMany({
    where: { AND: [scope, { status: { in: ["returned", "completed", "disputed"] }, returnedAt: { gte: week }, payments: { some: { kind: "owner_transfer", onHold: true } } }] },
    select: { id: true },
    take: 50,
  });
  for (const { id } of held) await releaseOwnerPayout(id);
  const unsettled = await prisma.booking.findMany({
    where: {
      AND: [scope],
      status: "completed",
      completedAt: { gte: week, lte: new Date(now.getTime() - 5 * 60_000) },
      depositPaise: { gt: 0 },
      dispute: { is: null },
      payments: { some: { kind: "charge", status: "succeeded" }, none: { kind: { in: ["deposit_refund", "deposit_claim"] } } },
    },
    select: { id: true },
    take: 50,
  });
  for (const { id } of unsettled) await settleDeposit(id);
}

/** One pass of the tracking sweep; the expiry sweeper runs it every minute. `scope` narrows it (tests). */
export async function runTrackingSweep(now = new Date(), scope: Prisma.BookingWhereInput = {}) {
  const reminders = await sendDueReminders(now, scope);
  const completed = await completeUndisputedReturns(now, scope);
  await finishInterruptedSettlements(now, scope);
  return { reminders, completed };
}
