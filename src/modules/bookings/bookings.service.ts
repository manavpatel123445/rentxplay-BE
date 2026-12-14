/**
 * The booking flow: request → approve / reject / cancel / expire → pay (payments module) → cancel
 * with refunds. Pickup, return, completion, disputes and reviews are in tracking.service.ts; the
 * tracker and allowed actions are pure rules in tracking-rules.ts.
 *
 * Every status change writes a BookingEvent (actor null = the system), so the booking page can
 * show a timeline. Double booking is impossible at the database level (bookings_no_overlap);
 * approve also checks first, so the usual answer is a clean 409 DATES_TAKEN.
 */
import { randomBytes } from "node:crypto";
import { Prisma } from "../../generated/prisma/client.ts";
import type { BookingStatus } from "../../generated/prisma/enums.ts";
import { runInBackground } from "../../lib/background.ts";
import { prisma } from "../../lib/db.ts";
import { addDays, fromDbDate, toDbDate, todayInKolkata } from "../../lib/dates.ts";
import { HttpError } from "../../lib/http-error.ts";
import { type Email, sendEmail } from "../../lib/mailer.ts";
import { orderByKeys, pageOf, type SortKey, whereAfter } from "../../lib/pagination.ts";
import { commissionOf } from "../../lib/pricing.ts";
import { isUuid } from "../../lib/validate.ts";
import { executePending, paymentSummary, planCancellationRefund } from "../payments/payments.service.ts";
import { byIdOrSlug, freeBetween, itemNotFound, mediaUrl, quoteItem, visible } from "../items/items.service.ts";
import { STRIKE_LIMIT } from "../items/owner-items.service.ts";
import { type CreateBookingInput, type MyBookingsQuery, type ReasonInput, TABS } from "./bookings.schemas.ts";
import { approvedMessage, cancelledMessage, expiredMessage, newRequestMessage, rejectedMessage, reviewedTitle } from "./emails.ts";
import { type ActionContext, allowedActions, buildTracker, nextStep, returnDueAt, reviewsCloseAt, type Role, type Who } from "./tracking-rules.ts";
import { runTrackingSweep } from "./tracking.service.ts";

export { allowedActions } from "./tracking-rules.ts";

/** The owner has this long to answer a request (cut short if the pickup day ends first). */
export const REQUEST_HOURS = 24;
/** How long past the payment window an authorised payment may take to be captured. */
export const CAPTURE_GRACE_MINUTES = 15;
/** After approval the renter has this long to pay before the dates are released. */
export const PAYMENT_MINUTES = 30;
/** Requests one renter may have waiting at once, so nobody can tie up many owners' calendars. */
export const MAX_OPEN_REQUESTS = 10;

const HOUR_MS = 3_600_000;

/** Statuses after payment, when both sides see each other's phone and the full address. */
export const PAID_OR_LATER: BookingStatus[] = ["paid", "picked_up", "returned", "completed", "disputed"];

export const bookingNotFound = () => new HttpError(404, "NOT_FOUND", "Booking not found.");
/** The renter can see the booking, so a 404 would be confusing: say who can do this. */
export const ownerOnly = (action: string, what = "request") => new HttpError(403, "FORBIDDEN", `Only the owner can ${action} this ${what}.`);

export const notify = (email: Email) => {
  runInBackground("booking email", () => sendEmail(email));
};

/** "12 Dec – 15 Dec 2026" for emails. */
export function dateRange(start: Date, end: Date) {
  const day = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
  const full = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return `${day.format(start)} – ${full.format(end)}`;
}

// ── Codes ─────────────────────────────────────────────────────────────────

/** No 0/O or 1/I, so a code read out over the phone isn't misheard. 32 letters: bytes map evenly. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function newCode() {
  return `RX-${[...randomBytes(6)].map((byte) => CODE_ALPHABET[byte % 32]).join("")}`;
}

// ── Output ────────────────────────────────────────────────────────────────

const summarySelect = {
  id: true,
  code: true,
  status: true,
  renterId: true,
  ownerId: true,
  startDate: true,
  endDate: true,
  days: true,
  handover: true,
  rentPaise: true,
  totalPaise: true,
  commissionPaise: true,
  expiresAt: true,
  createdAt: true,
  approvedAt: true,
  paidAt: true,
  pickedUpAt: true,
  returnedAt: true,
  completedAt: true,
  cancelledAt: true,
  lateFeePaise: true,
  item: { select: { id: true, slug: true, title: true, area: true, photos: { select: { s3Key: true }, orderBy: { position: "asc" }, take: 1 } } },
  renter: { select: { id: true, name: true } },
  owner: { select: { id: true, name: true } },
  reviews: { select: { authorId: true, rating: true, text: true, createdAt: true } },
  _count: { select: { handoverPhotos: { where: { stage: "pickup" } } } },
} satisfies Prisma.BookingSelect;

type SummaryRow = Prisma.BookingGetPayload<{ select: typeof summarySelect }>;

const roleOf = (row: { renterId: string }, viewerId: string): Role => (row.renterId === viewerId ? "renter" : "owner");

/** Everything the tracker and the actions need, from a summary or detail row. */
function trackingOf(row: SummaryRow, viewerId: string, now = new Date()) {
  const role = roleOf(row, viewerId);
  const startDay = fromDbDate(row.startDate);
  const endDay = fromDbDate(row.endDate);
  const today = todayInKolkata(now);
  const reviewedAt = row.reviews.find((review) => review.authorId === viewerId)?.createdAt ?? null;
  const ctx: ActionContext = { today, now, startDay, endDay, returnedAt: row.returnedAt, completedAt: row.completedAt, reviewed: reviewedAt !== null };
  const actions = allowedActions(row.status, role, ctx);
  const input = {
    status: row.status,
    role,
    now,
    today,
    startDay,
    endDay,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    approvedAt: row.approvedAt,
    paidAt: row.paidAt,
    pickedUpAt: row.pickedUpAt,
    returnedAt: row.returnedAt,
    completedAt: row.completedAt,
    cancelledAt: row.cancelledAt,
    lateFeePaise: row.lateFeePaise,
    reviewedAt,
    hasPickupPhoto: row._count.handoverPhotos > 0,
    actions,
  };
  return { role, input, actions, other: role === "renter" ? ("owner" as const) : ("renter" as const) };
}

function toSummary(row: SummaryRow, viewerId: string) {
  const role = roleOf(row, viewerId);
  const other = role === "renter" ? row.owner : row.renter;
  const cover = row.item.photos[0];
  const tracking = trackingOf(row, viewerId);
  const tracker = buildTracker(tracking.input);
  return {
    id: row.id,
    code: row.code,
    role,
    status: row.status,
    /** Same names as the request body, the quote and availability. */
    from: fromDbDate(row.startDate),
    to: fromDbDate(row.endDate),
    days: row.days,
    handover: row.handover,
    totalPaise: row.totalPaise,
    /** What the owner receives: the rent less commission. Only the owner sees it. */
    payoutPaise: role === "owner" ? row.rentPaise - row.commissionPaise : null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    item: { id: row.item.id, slug: row.item.slug, title: row.item.title, area: row.item.area, coverPhotoUrl: cover ? mediaUrl(cover.s3Key) : null },
    otherParty: { id: other.id, name: other.name },
    /** For list rows: the step the booking waits on and what happens next (the detail adds every step). */
    tracker: { current: tracker.current, next: nextStep(tracking.input, tracking.other, tracking.actions) },
  };
}

const detailSelect = {
  ...summarySelect,
  deliveryAddress: true,
  ratePaise: true,
  serviceFeePaise: true,
  deliveryFeePaise: true,
  depositPaise: true,
  lateFeePaise: true,
  approvedAt: true,
  paidAt: true,
  pickedUpAt: true,
  returnedAt: true,
  completedAt: true,
  cancelledAt: true,
  cancelledBy: true,
  cancelReason: true,
  item: {
    select: {
      id: true,
      slug: true,
      title: true,
      area: true,
      pickupInstructions: true,
      photos: { select: { s3Key: true }, orderBy: { position: "asc" }, take: 1 },
    },
  },
  renter: { select: { id: true, name: true, phone: true } },
  owner: { select: { id: true, name: true, phone: true } },
  handoverPhotos: { select: { id: true, stage: true, s3Key: true, takenAt: true, uploadedBy: true }, orderBy: [{ takenAt: "asc" }, { id: "asc" }] },
  dispute: {
    select: { openedBy: true, reason: true, claimPaise: true, status: true, ownerKeepsPaise: true, resolutionNote: true, createdAt: true, resolvedAt: true },
  },
  events: { select: { actorId: true, fromStatus: true, toStatus: true, note: true, createdAt: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
} satisfies Prisma.BookingSelect;

type DetailRow = Prisma.BookingGetPayload<{ select: typeof detailSelect }>;

const addressShape = { label: true, line1: true, line2: true, area: true, pincode: true, lat: true, lng: true } satisfies Prisma.AddressSelect;
type AddressSnapshot = Prisma.AddressGetPayload<{ select: typeof addressShape }>;

function toDetail(row: DetailRow, viewerId: string, payment: Awaited<ReturnType<typeof paymentSummary>>) {
  const role = roleOf(row, viewerId);
  const paid = PAID_OR_LATER.includes(row.status);
  const other = role === "renter" ? row.owner : row.renter;
  const address = row.deliveryAddress as AddressSnapshot | null;
  const actorOf = (actorId: string | null): Who => {
    if (actorId === null) return "system";
    if (actorId === row.renterId) return "renter";
    if (actorId === row.ownerId) return "owner";
    return "admin";
  };
  const tracking = trackingOf(row, viewerId);
  // No second "pay" while Razorpay is capturing the first payment.
  const actions = tracking.actions.filter((action) => action !== "pay" || payment.status !== "processing");
  const actors: Partial<Record<BookingStatus, Who>> = {};
  for (const event of row.events) actors[event.toStatus] = actorOf(event.actorId);
  const reviewOf = (authorId: string) => {
    const review = row.reviews.find((one) => one.authorId === authorId);
    return review ? { rating: review.rating, text: review.text, createdAt: review.createdAt.toISOString() } : null;
  };
  // The other side's review stays hidden until the viewer has written theirs or the window closed,
  // so nobody can copy or answer it.
  const mine = reviewOf(viewerId);
  const theirsVisible = mine !== null || (row.completedAt !== null && new Date() >= reviewsCloseAt(row.completedAt));
  return {
    ...toSummary(row, viewerId),
    // Contact details are shared only once the renter has paid.
    otherParty: { id: other.id, name: other.name, phone: paid ? other.phone : null },
    price: {
      ratePaise: row.ratePaise,
      rentPaise: row.rentPaise,
      serviceFeePaise: row.serviceFeePaise,
      deliveryFeePaise: row.deliveryFeePaise,
      depositPaise: row.depositPaise,
      lateFeePaise: row.lateFeePaise,
      totalPaise: row.totalPaise,
      commissionPaise: role === "owner" ? row.commissionPaise : null,
      payoutPaise: role === "owner" ? row.rentPaise - row.commissionPaise : null,
    },
    // The owner sees only the area and pincode until the renter pays.
    deliveryAddress: address && (role === "renter" || paid ? address : { area: address.area, pincode: address.pincode }),
    pickupInstructions: role === "renter" && paid ? row.item.pickupInstructions : null,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    paidAt: row.paidAt?.toISOString() ?? null,
    pickedUpAt: row.pickedUpAt?.toISOString() ?? null,
    returnedAt: row.returnedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    cancelledBy: row.cancelledBy === null ? null : actorOf(row.cancelledBy),
    /** The owner's reason for rejecting, or the canceller's reason. */
    reason: row.cancelReason,
    allowedActions: actions,
    /** The item is due back by then (India time on the return day); later adds a late fee. */
    returnDueAt: returnDueAt(fromDbDate(row.endDate)).toISOString(),
    /** Seven steps from request to review and the one thing that happens next. */
    tracker: buildTracker({ ...tracking.input, actions, actors }),
    /** Pickup and return photos from both sides, timestamped by the API. */
    photos: row.handoverPhotos.map((photo) => ({
      id: photo.id,
      stage: photo.stage,
      url: mediaUrl(photo.s3Key),
      takenAt: photo.takenAt.toISOString(),
      by: photo.uploadedBy === row.renterId ? "renter" : "owner",
    })),
    reviews: {
      mine,
      /** Null while hidden (see theirsWritten). */
      theirs: theirsVisible ? reviewOf(role === "renter" ? row.ownerId : row.renterId) : null,
      theirsWritten: row.reviews.some((one) => one.authorId !== viewerId),
    },
    dispute: row.dispute && {
      status: row.dispute.status,
      openedBy: actorOf(row.dispute.openedBy),
      reason: row.dispute.reason,
      claimPaise: row.dispute.claimPaise,
      ownerKeepsPaise: row.dispute.ownerKeepsPaise,
      resolutionNote: row.dispute.resolutionNote,
      createdAt: row.dispute.createdAt.toISOString(),
      resolvedAt: row.dispute.resolvedAt?.toISOString() ?? null,
    },
    /** Confirmed by the API (checkout signature or webhook); refunds and payouts move with webhooks. */
    payment,
    timeline: row.events.map((event) => ({
      from: event.fromStatus,
      to: event.toStatus,
      by: actorOf(event.actorId),
      note: event.note,
      at: event.createdAt.toISOString(),
    })),
  };
}

// ── Expiry ────────────────────────────────────────────────────────────────

const EXPIRY_REASON: Record<"requested" | "approved", { note: string; why: string }> = {
  requested: { note: "no answer in time", why: "the owner didn't answer in time." },
  approved: { note: "not paid in time", why: `it wasn't paid within ${PAYMENT_MINUTES} minutes.` },
};

/**
 * Marks requested/approved bookings past `expiresAt` (within `where`) as expired and emails the
 * renter. Runs on a timer and before each read or action, so nobody sees a stale status. Each row
 * changes only if it's still in the status we read, so overlapping runs email once.
 */
export async function expireStaleBookings(where: Prisma.BookingWhereInput = {}): Promise<number> {
  const now = new Date();
  // Checkout was opened (an order exists) or a payment awaits capture: wait CAPTURE_GRACE_MINUTES past
  // the window, so a payment finishing in the last seconds isn't refunded. No new payment can start.
  const capturing: Prisma.BookingWhereInput = {
    status: "approved",
    expiresAt: { gt: new Date(now.getTime() - CAPTURE_GRACE_MINUTES * 60_000) },
    payments: { some: { kind: "charge", status: { in: ["created", "pending"] } } },
  };
  const stale = await prisma.booking.findMany({
    where: { AND: [where, { status: { in: ["requested", "approved"] }, expiresAt: { lte: now } }, { NOT: capturing }] },
    select: {
      id: true,
      code: true,
      status: true,
      item: { select: { title: true, status: true } },
      renter: { select: { email: true } },
      payments: { where: { kind: "charge" }, select: { id: true }, take: 1 },
    },
    take: 200,
  });
  let expired = 0;
  for (const booking of stale) {
    const from = booking.status as "requested" | "approved";
    const changed = await prisma.$transaction(async (tx) => {
      const { count } = await tx.booking.updateMany({ where: { id: booking.id, status: from, expiresAt: { lte: now }, NOT: capturing }, data: { status: "expired" } });
      if (count === 1) {
        await tx.bookingEvent.create({ data: { bookingId: booking.id, actorId: null, fromStatus: from, toStatus: "expired", note: EXPIRY_REASON[from].note } });
      }
      return count === 1;
    });
    if (changed) {
      expired += 1;
      notify(
        expiredMessage({ to: booking.renter.email, id: booking.id, code: booking.code, title: reviewedTitle(booking.item), why: EXPIRY_REASON[from].why, mayHavePaid: booking.payments.length > 0 }),
      );
    }
  }
  return expired;
}

const partyOf = (userId: string): Prisma.BookingWhereInput => ({ OR: [{ renterId: userId }, { ownerId: userId }] });

// ── Reads ─────────────────────────────────────────────────────────────────

export async function getBooking(id: string, viewerId: string) {
  if (!isUuid(id)) throw bookingNotFound();
  await expireStaleBookings({ id, ...partyOf(viewerId) });
  // Anyone but the renter and the owner gets 404, not 403: booking ids reveal nothing.
  const row = await prisma.booking.findFirst({ where: { id, ...partyOf(viewerId) }, select: detailSelect });
  if (!row) throw bookingNotFound();
  return toDetail(row, viewerId, await paymentSummary(row.id, roleOf(row, viewerId)));
}

const MY_BOOKINGS_ORDER = [
  { field: "createdAt", dir: "desc", type: "date" },
  { field: "id", dir: "desc", type: "uuid" },
] as const satisfies readonly SortKey[];

export async function listMyBookings(userId: string, query: MyBookingsQuery) {
  const side: Prisma.BookingWhereInput = query.role === "owner" ? { ownerId: userId } : { renterId: userId };
  await expireStaleBookings(side);
  const tabs: Record<string, readonly BookingStatus[]> = TABS[query.role];
  const statuses = query.tab === undefined ? undefined : tabs[query.tab];
  const after = whereAfter<Prisma.BookingWhereInput>(MY_BOOKINGS_ORDER, query.cursor);
  const rows = await prisma.booking.findMany({
    where: { ...side, ...(statuses && { status: { in: [...statuses] } }), ...(after && { AND: [after] }) },
    orderBy: orderByKeys(MY_BOOKINGS_ORDER),
    take: query.limit + 1,
    select: { ...summarySelect, createdAt: true },
  });
  const { page, nextCursor } = pageOf(MY_BOOKINGS_ORDER, rows, query.limit);
  return { data: page.map((row) => toSummary(row, userId)), nextCursor };
}

// ── Request ───────────────────────────────────────────────────────────────

/** A request expires after 24 hours, or when the pickup day ends in India if that's sooner. */
function requestExpiry(startDate: string, now = Date.now()) {
  const endOfPickupDay = Date.parse(`${addDays(startDate, 1)}T00:00:00+05:30`);
  return new Date(Math.min(now + REQUEST_HOURS * HOUR_MS, endOfPickupDay));
}

const isUniqueViolation = (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

/**
 * POST /bookings. Prices come from the server's quote, never the client. Asking again for the same
 * item and dates while the first request is waiting returns that request (200) instead of a copy,
 * so a double tap or a retry after a timeout is safe.
 */
export async function createBooking(renterId: string, input: CreateBookingInput): Promise<{ booking: ReturnType<typeof toDetail>; created: boolean }> {
  const item = await prisma.item.findFirst({
    where: { AND: [visible, byIdOrSlug(input.itemId)] },
    select: { id: true, ownerId: true, title: true, owner: { select: { email: true } } },
  });
  if (!item) throw itemNotFound();
  if (item.ownerId === renterId) throw new HttpError(422, "CANNOT_BOOK_OWN_ITEM", "You can't rent your own listing.");

  // Checks min/max days, delivery, the address and radius, and that the dates are free.
  const price = await quoteItem(item.id, input, renterId);

  let deliveryAddress: AddressSnapshot | null = null;
  if (input.handover === "delivery" && input.addressId !== undefined) {
    deliveryAddress = await prisma.address.findFirst({ where: { id: input.addressId, userId: renterId }, select: addressShape });
    if (!deliveryAddress) throw new HttpError(404, "NOT_FOUND", "That address isn't one of yours.", { addressId: "Choose one of your saved addresses." });
  }

  const startDate = toDbDate(input.from);
  const endDate = toDbDate(input.to);

  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await prisma.$transaction(async (tx) => {
        // One request at a time per renter, so the duplicate check and the cap can't be raced.
        await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${renterId}::uuid FOR UPDATE`;
        const existing = await tx.booking.findFirst({
          where: { renterId, itemId: item.id, startDate, endDate, status: "requested" },
          select: { id: true, code: true },
        });
        if (existing) return { ...existing, created: false };

        if ((await tx.booking.count({ where: { renterId, status: "requested" } })) >= MAX_OPEN_REQUESTS) {
          throw new HttpError(
            409,
            "TOO_MANY_OPEN_REQUESTS",
            `You have ${MAX_OPEN_REQUESTS} requests waiting for owners to answer. Wait for an answer or cancel one first.`,
          );
        }

        const booking = await tx.booking.create({
          data: {
            code: newCode(),
            itemId: item.id,
            renterId,
            ownerId: item.ownerId,
            startDate,
            endDate,
            days: price.days,
            handover: input.handover,
            deliveryAddress: deliveryAddress ?? Prisma.DbNull,
            ratePaise: price.ratePaise,
            rentPaise: price.rentPaise,
            serviceFeePaise: price.serviceFeePaise,
            deliveryFeePaise: price.deliveryFeePaise,
            depositPaise: price.depositPaise,
            commissionPaise: commissionOf(price.rentPaise),
            totalPaise: price.totalPaise,
            status: "requested",
            expiresAt: requestExpiry(input.from),
          },
          select: { id: true, code: true },
        });
        await tx.bookingEvent.create({ data: { bookingId: booking.id, actorId: renterId, fromStatus: null, toStatus: "requested" } });
        return { ...booking, created: true };
      });

      if (result.created) {
        notify(newRequestMessage({ to: item.owner.email, id: result.id, code: result.code, title: item.title, dates: dateRange(startDate, endDate) }));
      }
      return { booking: await getBooking(result.id, renterId), created: result.created };
    } catch (error) {
      // A booking code collided (1 in a billion): try again with a new one.
      if (isUniqueViolation(error) && attempt < 3) continue;
      throw error;
    }
  }
}

// ── Owner and renter actions ──────────────────────────────────────────────

export function invalidTransition(status: BookingStatus, action: string): HttpError {
  const now: Partial<Record<BookingStatus, string>> = {
    expired: "This booking has expired.",
    cancelled: "This booking was cancelled.",
    rejected: "This booking was declined.",
  };
  return new HttpError(409, "INVALID_TRANSITION", `${now[status] ?? `This booking is ${status.replace("_", " ")}.`} You can't ${action} it now.`);
}

/** Locks the booking row for the rest of the transaction and returns it, or 404 if the caller isn't on it. */
export async function lockBooking(tx: Prisma.TransactionClient, id: string, userId: string) {
  await tx.$queryRaw`SELECT 1 FROM bookings WHERE id = ${id}::uuid FOR UPDATE`;
  const booking = await tx.booking.findFirst({
    where: { id, ...partyOf(userId) },
    select: {
      id: true,
      code: true,
      status: true,
      renterId: true,
      ownerId: true,
      itemId: true,
      startDate: true,
      endDate: true,
      expiresAt: true,
      ratePaise: true,
      depositPaise: true,
      pickedUpAt: true,
      returnedAt: true,
      item: { select: { title: true, status: true } },
      renter: { select: { email: true } },
      owner: { select: { email: true } },
    },
  });
  if (!booking) throw bookingNotFound();
  if (booking.expiresAt !== null && booking.expiresAt <= new Date() && (booking.status === "requested" || booking.status === "approved")) {
    // The sweep runs just before; this covers the last few milliseconds.
    throw invalidTransition("expired", "change");
  }
  return booking;
}

export type Locked = Awaited<ReturnType<typeof lockBooking>>;

export async function moveTo(
  tx: Prisma.TransactionClient,
  booking: Locked,
  to: BookingStatus,
  actorId: string | null,
  data: Prisma.BookingUpdateInput = {},
  note: string | null = null,
) {
  await tx.booking.update({ where: { id: booking.id }, data: { ...data, status: to } });
  await tx.bookingEvent.create({ data: { bookingId: booking.id, actorId, fromStatus: booking.status, toStatus: to, note } });
}

export const mailOf = (booking: Locked, to: string) => ({ to, id: booking.id, code: booking.code, title: reviewedTitle(booking.item) });

/** The database's own no-double-booking rule fired (two approvals raced past the check). */
function isOverlapViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const meta = error instanceof Prisma.PrismaClientKnownRequestError ? JSON.stringify(error.meta ?? {}) : "";
  return `${error.message} ${meta}`.includes("bookings_no_overlap") || meta.includes("23P01");
}

const datesTaken = () => new HttpError(409, "DATES_TAKEN", "Those dates are already booked for this item.");

/**
 * The owner accepts a request. The item row is locked, so two approvals for one item run one
 * after the other; other waiting requests that overlap are expired ("dates taken").
 */
export async function approveBooking(id: string, ownerId: string) {
  if (!isUuid(id)) throw bookingNotFound();
  await expireStaleBookings({ id });

  let result: { booking: Locked; others: { id: string; code: string; email: string }[] };
  try {
    result = await prisma.$transaction(async (tx) => {
      const head = await tx.booking.findFirst({ where: { id, ...partyOf(ownerId) }, select: { itemId: true, ownerId: true } });
      if (!head) throw bookingNotFound();
      if (head.ownerId !== ownerId) throw ownerOnly("approve");
      // Item first, then booking: the same order everywhere, so approvals can't deadlock.
      await tx.$queryRaw`SELECT 1 FROM items WHERE id = ${head.itemId}::uuid FOR UPDATE`;
      const booking = await lockBooking(tx, id, ownerId);
      if (booking.status !== "requested") throw invalidTransition(booking.status, "approve");

      const start = fromDbDate(booking.startDate);
      const end = fromDbDate(booking.endDate);
      if (start < todayInKolkata()) throw new HttpError(409, "START_DATE_PASSED", "The pickup date has passed. The renter needs to send a new request.");

      const parties = await tx.booking.findUniqueOrThrow({
        where: { id },
        select: { renter: { select: { blockedAt: true, deletedAt: true } }, item: { select: { status: true, deletedAt: true } } },
      });
      if (parties.renter.blockedAt !== null || parties.renter.deletedAt !== null) {
        throw new HttpError(409, "RENTER_UNAVAILABLE", "This renter's account is no longer active.");
      }
      if (parties.item.deletedAt !== null || (parties.item.status !== "live" && parties.item.status !== "paused")) {
        throw new HttpError(409, "ITEM_UNAVAILABLE", "This listing can't be rented right now.");
      }
      if ((await tx.item.count({ where: { id: booking.itemId, NOT: freeBetween(start, end) } })) > 0) throw datesTaken();

      const now = new Date();
      await moveTo(tx, booking, "approved", ownerId, { approvedAt: now, expiresAt: new Date(now.getTime() + PAYMENT_MINUTES * 60_000) });

      const overlapping = await tx.booking.findMany({
        where: { itemId: booking.itemId, id: { not: id }, status: "requested", startDate: { lt: booking.endDate }, endDate: { gt: booking.startDate } },
        select: { id: true, code: true, renter: { select: { email: true } } },
      });
      if (overlapping.length > 0) {
        await tx.booking.updateMany({ where: { id: { in: overlapping.map((other) => other.id) }, status: "requested" }, data: { status: "expired" } });
        await tx.bookingEvent.createMany({
          data: overlapping.map((other) => ({ bookingId: other.id, actorId: null, fromStatus: "requested" as const, toStatus: "expired" as const, note: "dates taken" })),
        });
      }
      return { booking, others: overlapping.map((other) => ({ id: other.id, code: other.code, email: other.renter.email })) };
    });
  } catch (error) {
    if (isOverlapViolation(error)) throw datesTaken();
    throw error;
  }

  const { booking, others } = result;
  notify(approvedMessage(mailOf(booking, booking.renter.email)));
  for (const other of others) {
    notify(expiredMessage({ to: other.email, id: other.id, code: other.code, title: reviewedTitle(booking.item), why: "the owner accepted another request for those dates." }));
  }
  return getBooking(id, ownerId);
}

/** The owner declines a waiting request. The reason is shown to the renter in the app. */
export async function rejectBooking(id: string, ownerId: string, input: ReasonInput) {
  if (!isUuid(id)) throw bookingNotFound();
  await expireStaleBookings({ id });
  const booking = await prisma.$transaction(async (tx) => {
    const locked = await lockBooking(tx, id, ownerId);
    if (locked.ownerId !== ownerId) throw ownerOnly("decline");
    if (locked.status !== "requested") throw invalidTransition(locked.status, "decline");
    await moveTo(tx, locked, "rejected", ownerId, { cancelReason: input.reason ?? null }, input.reason ?? null);
    return locked;
  });
  notify(rejectedMessage(mailOf(booking, booking.renter.email)));
  return getBooking(id, ownerId);
}

/**
 * Either side cancels before pickup: the renter while requested, approved or paid; the owner once
 * approved or paid (a waiting request is declined instead). Unpaid: no refund and no strike. Paid:
 * refunds per the PRD (payment-rules.ts cancellationRefund), and an owner who cancels gets a strike.
 */
export async function cancelBooking(id: string, userId: string, input: ReasonInput) {
  if (!isUuid(id)) throw bookingNotFound();
  await expireStaleBookings({ id });
  const { booking, by } = await prisma.$transaction(async (tx) => {
    const locked = await lockBooking(tx, id, userId);
    const role: Role = locked.renterId === userId ? "renter" : "owner";
    if (PAID_OR_LATER.includes(locked.status) && locked.status !== "paid") {
      throw new HttpError(409, "CANCEL_AFTER_PICKUP_UNAVAILABLE", "This rental has started. To cancel it, contact support.");
    }
    if (role === "owner" && locked.status === "requested") {
      throw new HttpError(409, "INVALID_TRANSITION", "Decline the request instead of cancelling it.");
    }
    if (locked.status !== "requested" && locked.status !== "approved" && locked.status !== "paid") throw invalidTransition(locked.status, "cancel");
    if (locked.status === "paid") {
      await planCancellationRefund(tx, locked.id, role);
      if (role === "owner") {
        const { strikes } = await tx.user.update({ where: { id: locked.ownerId }, data: { strikes: { increment: 1 } }, select: { strikes: true } });
        // The third strike pauses every live listing, not only new ones (owner-items refuses those).
        if (strikes >= STRIKE_LIMIT) await tx.item.updateMany({ where: { ownerId: locked.ownerId, status: "live", deletedAt: null }, data: { status: "paused" } });
      }
    }
    await moveTo(tx, locked, "cancelled", userId, { cancelledAt: new Date(), cancelledBy: userId, cancelReason: input.reason ?? null }, input.reason ?? null);
    return { booking: locked, by: role };
  });
  // Refunds and transfer reversals go to Razorpay after the answer; the sweeper retries failures.
  if (booking.status === "paid") runInBackground("cancellation refund", () => executePending(id));
  // Nobody needs an email about a request they never answered; the owner sees it disappear.
  const paid = booking.status === "paid";
  if (by === "owner") notify(cancelledMessage({ ...mailOf(booking, booking.renter.email), by, paid }));
  else if (booking.status === "approved" || booking.status === "paid") notify(cancelledMessage({ ...mailOf(booking, booking.owner.email), by, paid }));
  return getBooking(id, userId);
}

/**
 * Every minute while the server runs (not in tests): expires stale bookings, then sends due
 * reminders and completes returns nobody disputed within 48 hours. Returns a stop function.
 */
export function startExpirySweeper(everyMs = 60_000): () => void {
  const timer = setInterval(() => {
    expireStaleBookings()
      .catch((error: unknown) => {
        console.error("booking expiry sweep failed:", error);
      })
      .then(() => runTrackingSweep())
      .catch((error: unknown) => {
        console.error("booking tracking sweep failed:", error);
      });
  }, everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
