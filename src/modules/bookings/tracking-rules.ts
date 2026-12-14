/**
 * Booking tracking rules as pure functions (PRD FR-23 to FR-28 and the business-rules table): when
 * pickup opens, when the item is due back, the late fee, the 48-hour dispute window, which actions
 * each side has, and the tracker the booking page draws. Free of the database so they are easy to
 * test and to read next to the PRD.
 */
import type { BookingStatus } from "../../generated/prisma/enums.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The item is due back by this hour (India time) on the return day; later counts as late. */
export const RETURN_BY_HOUR = 20;
/** Late fee per extra day or part day, as a multiple of the booking's day rate. */
export const LATE_FEE_MULTIPLIER = 1.5;
/** After the return, the owner has this long to confirm the condition or report a problem. */
export const DISPUTE_HOURS = 48;
/** Reviews can be written for this long after completion; until then each stays hidden until both are in. */
export const REVIEW_DAYS = 14;

/** When the review window closes. */
export const reviewsCloseAt = (completedAt: Date) => new Date(completedAt.getTime() + REVIEW_DAYS * DAY_MS);

export type Role = "renter" | "owner";

/** 00:00 India time on a YYYY-MM-DD day. */
export const startOfDayInKolkata = (day: string) => new Date(`${day}T00:00:00+05:30`);

/** When the item is due back: RETURN_BY_HOUR on the return day, India time. */
export const returnDueAt = (endDay: string) => new Date(`${endDay}T${String(RETURN_BY_HOUR).padStart(2, "0")}:00:00+05:30`);

/** When the dispute window closes and the deposit is settled without the owner. */
export const disputeClosesAt = (returnedAt: Date) => new Date(returnedAt.getTime() + DISPUTE_HOURS * HOUR_MS);

/** Pickup is open from the pickup day until the return day ends (India time). */
export function pickupWindow(startDay: string, endDay: string, today: string): "early" | "open" | "passed" {
  if (today < startDay) return "early";
  if (today > endDay) return "passed";
  return "open";
}

/**
 * 1.5 × the day rate for each extra day or part day after the due time (PRD: "1 day late at
 * ₹500/day = ₹750"). Taken from the deposit when it is settled (depositSplit clamps it there).
 */
export function lateFeeOf(ratePaise: number, dueAt: Date, returnedAt: Date): { lateDays: number; lateFeePaise: number } {
  const lateMs = returnedAt.getTime() - dueAt.getTime();
  if (lateMs <= 0) return { lateDays: 0, lateFeePaise: 0 };
  const lateDays = Math.ceil(lateMs / DAY_MS);
  return { lateDays, lateFeePaise: lateDays * Math.round(ratePaise * LATE_FEE_MULTIPLIER) };
}

/**
 * The earliest a renter's return photo can count as the return time: the start of the return day
 * (India time), and never before pickup. An earlier photo is ignored, so a renter can't photograph
 * the item just after pickup, keep it for days and pay no late fee.
 */
export function returnPhotoCountsFrom(endDay: string, pickedUpAt: Date | null): Date {
  const dayStarts = startOfDayInKolkata(endDay);
  return pickedUpAt !== null && pickedUpAt > dayStarts ? pickedUpAt : dayStarts;
}

/**
 * The moment the item counts as returned for the late fee: the owner's confirmation, or the
 * renter's first return photo from the return day on, if that came earlier (an owner who confirms
 * late can't add days).
 */
export function effectiveReturnTime(confirmedAt: Date, renterReturnPhotoAt: Date | null): Date {
  return renterReturnPhotoAt !== null && renterReturnPhotoAt < confirmedAt ? renterReturnPhotoAt : confirmedAt;
}

// ── Actions ───────────────────────────────────────────────────────────────

export type ActionContext = {
  /** Today in India, YYYY-MM-DD. */
  today: string;
  now: Date;
  startDay: string;
  endDay: string;
  returnedAt: Date | null;
  completedAt?: Date | null;
  /** The viewer has already reviewed this booking. */
  reviewed: boolean;
};

/** What the viewer can do next; the app shows a button for each, the main one first. */
export function allowedActions(status: BookingStatus, role: Role, ctx?: ActionContext): string[] {
  const pickupOpen = ctx !== undefined && pickupWindow(ctx.startDay, ctx.endDay, ctx.today) === "open";
  const disputeOpen = ctx?.returnedAt != null && ctx.now < disputeClosesAt(ctx.returnedAt);
  switch (status) {
    case "requested":
      return role === "owner" ? ["approve", "reject"] : ["cancel"];
    case "approved":
      return role === "owner" ? ["cancel"] : ["pay", "cancel"];
    case "paid":
      return pickupOpen ? ["pickup", "add_photo", "cancel"] : ["cancel"];
    case "picked_up":
      return role === "owner" ? ["return", "add_photo"] : ["add_photo"];
    case "returned":
      if (role === "owner") return disputeOpen ? ["complete", "dispute", "add_photo"] : ["complete"];
      return disputeOpen ? ["dispute", "add_photo"] : [];
    case "disputed":
      return ["add_photo"];
    case "completed":
      if (ctx === undefined || ctx.reviewed) return [];
      return ctx.completedAt != null && ctx.now >= reviewsCloseAt(ctx.completedAt) ? [] : ["review"];
    default:
      return [];
  }
}

/** Which photo stage `add_photo` adds to in this status, or null when photos are closed. */
export function photoStageFor(status: BookingStatus): "pickup" | "return" | null {
  if (status === "paid") return "pickup";
  if (status === "picked_up" || status === "returned" || status === "disputed") return "return";
  return null;
}

// ── Tracker ───────────────────────────────────────────────────────────────

export const STEPS = ["requested", "approved", "paid", "picked_up", "returned", "completed", "reviewed"] as const;
export type StepKey = (typeof STEPS)[number];
export type StepState = "done" | "current" | "upcoming" | "skipped";
export type Who = "renter" | "owner" | "both" | "admin" | "system";

export type TrackerStep = {
  key: StepKey;
  state: StepState;
  /** Done: when it happened. Current or upcoming: when it is planned, if known. */
  at: string | null;
  /** Who did it (done steps only). */
  by: Who | null;
};

export type NextStep = {
  /** Whose move it is. */
  who: Who;
  /** The viewer's button for it (one of allowedActions), or null when the viewer only waits. */
  action: string | null;
  /** What to do or what happens next, written for the viewer. */
  label: string;
  /** The deadline or the planned time, for a countdown. */
  dueAt: string | null;
};

export type TrackerInput = {
  status: BookingStatus;
  role: Role;
  now: Date;
  today: string;
  startDay: string;
  endDay: string;
  expiresAt: Date | null;
  createdAt: Date;
  approvedAt: Date | null;
  paidAt: Date | null;
  pickedUpAt: Date | null;
  returnedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  lateFeePaise: number;
  /** The viewer's review, if written. */
  reviewedAt: Date | null;
  /** Some pickup photo exists (pickup needs one). */
  hasPickupPhoto: boolean;
  /** Who moved the booking into each status, from its events. Optional on list rows. */
  actors?: Partial<Record<BookingStatus, Who>>;
  actions: string[];
};

const ENDED = new Set<BookingStatus>(["rejected", "expired", "cancelled"]);

/** Which steps a status has reached. */
const REACHED: Record<BookingStatus, number> = {
  requested: 1,
  approved: 2,
  paid: 3,
  picked_up: 4,
  returned: 5,
  disputed: 5,
  completed: 6,
  rejected: 1,
  expired: 1,
  cancelled: 1,
};

const shortDay = (day: string) =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));
const iso = (date: Date | null) => date?.toISOString() ?? null;

/** "8 pm" for 20. */
export const hourLabel = (hour: number) => `${hour % 12 === 0 ? 12 : hour % 12} ${hour >= 12 ? "pm" : "am"}`;
/** "8 pm on 19 Dec": when a booking ending that day is due back. */
export const returnByLabel = (endDay: string) => `${hourLabel(RETURN_BY_HOUR)} on ${shortDay(endDay)}`;

/**
 * The tracker for GET /bookings/:id: seven steps from request to review, and the one thing that
 * happens next. Steps a booking never reached because it ended are "skipped".
 */
export function buildTracker(input: TrackerInput) {
  const { status, role, actions } = input;
  const other: Role = role === "renter" ? "owner" : "renter";
  // A cancelled booking reached "approved" or "paid" if it has those timestamps.
  const reached = ENDED.has(status) ? (input.paidAt ? 3 : input.approvedAt ? 2 : 1) : REACHED[status];
  const ended = ENDED.has(status);

  const happenedAt: Record<StepKey, Date | null> = {
    requested: input.createdAt,
    approved: input.approvedAt,
    paid: input.paidAt,
    picked_up: input.pickedUpAt,
    returned: input.returnedAt,
    completed: input.completedAt,
    reviewed: input.reviewedAt,
  };
  const plannedAt: Partial<Record<StepKey, Date | null>> = {
    approved: status === "requested" ? input.expiresAt : null,
    paid: status === "approved" ? input.expiresAt : null,
    picked_up: startOfDayInKolkata(input.startDay),
    returned: returnDueAt(input.endDay),
    completed: input.returnedAt ? disputeClosesAt(input.returnedAt) : null,
  };
  const byOf = (key: StepKey): Who | null => {
    if (key === "requested") return "renter";
    if (key === "paid") return "renter";
    if (key === "reviewed") return role;
    return input.actors?.[key as BookingStatus] ?? null;
  };

  const doneCount = input.reviewedAt !== null && status === "completed" ? 7 : reached;
  const steps: TrackerStep[] = STEPS.map((key, index) => {
    if (index < doneCount) return { key, state: "done", at: iso(happenedAt[key]), by: byOf(key) };
    if (ended) return { key, state: "skipped", at: null, by: null };
    return { key, state: index === doneCount ? "current" : "upcoming", at: iso(plannedAt[key] ?? null), by: null };
  });
  const current = steps.find((step) => step.state === "current")?.key ?? null;

  return {
    current,
    steps,
    next: nextStep(input, other, actions),
    /** Set when the booking stopped early: rejected, expired or cancelled. */
    ended: ended ? { status, at: iso(input.cancelledAt) } : null,
  };
}

/** The "what's next" card: whose move, the viewer's button, and a deadline for the countdown. */
export function nextStep(input: Omit<TrackerInput, "actors">, other: Role, actions: string[]): NextStep | null {
  const { status, role } = input;
  const mine = (action: string) => (actions.includes(action) ? action : null);
  const due = (date: Date | null) => date?.toISOString() ?? null;
  const returnBy = returnByLabel(input.endDay);

  switch (status) {
    case "requested":
      return role === "owner"
        ? { who: "owner", action: mine("approve"), label: "Accept or decline this request", dueAt: due(input.expiresAt) }
        : { who: "owner", action: null, label: "Waiting for the owner to answer", dueAt: due(input.expiresAt) };
    case "approved":
      return role === "renter"
        ? { who: "renter", action: mine("pay"), label: "Pay to confirm your booking", dueAt: due(input.expiresAt) }
        : { who: "renter", action: null, label: "Waiting for the renter to pay", dueAt: due(input.expiresAt) };
    case "paid": {
      const window = pickupWindow(input.startDay, input.endDay, input.today);
      if (window === "early") {
        return { who: "both", action: null, label: `Pickup on ${shortDay(input.startDay)}`, dueAt: due(startOfDayInKolkata(input.startDay)) };
      }
      if (window === "passed") return { who: "admin", action: null, label: "The pickup day has passed. Contact support", dueAt: null };
      // Pickup stays open until the return day ends, but there's no point after the item is due back.
      const by = due(returnDueAt(input.endDay));
      return input.hasPickupPhoto
        ? { who: "both", action: mine("pickup"), label: "Confirm the pickup once the item changes hands", dueAt: by }
        : { who: "both", action: mine("add_photo"), label: "Add a photo of the item, then confirm the pickup", dueAt: by };
    }
    case "picked_up": {
      const dueAt = returnDueAt(input.endDay);
      const late = input.now > dueAt;
      if (role === "owner") {
        return { who: "owner", action: mine("return"), label: late ? "Overdue: confirm the return once you get it back" : "Confirm the return once you get it back", dueAt: due(dueAt) };
      }
      return { who: "renter", action: mine("add_photo"), label: late ? "Overdue: return it now, a late fee applies" : `Return it by ${returnBy}`, dueAt: due(dueAt) };
    }
    case "returned": {
      const closes = input.returnedAt ? disputeClosesAt(input.returnedAt) : null;
      return role === "owner"
        ? { who: "owner", action: mine("complete"), label: "Check the condition: confirm it's fine or report a problem", dueAt: due(closes) }
        : { who: "owner", action: null, label: "The owner is checking the condition. Your deposit comes back after that", dueAt: due(closes) };
    }
    case "disputed":
      return { who: "admin", action: null, label: "GearLoop is reviewing the problem and will split the deposit", dueAt: null };
    case "completed":
      if (input.reviewedAt !== null || !actions.includes("review")) return null;
      return { who: role, action: "review", label: `Rate the ${other}`, dueAt: due(input.completedAt ? reviewsCloseAt(input.completedAt) : null) };
    default:
      return null;
  }
}
