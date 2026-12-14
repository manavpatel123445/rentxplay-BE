/**
 * Payment rules as pure functions (PRD business rules, ADR 0004 in the web repo): what a booking
 * charges, the payment window, Razorpay signatures, and how much each refund returns. Kept free of
 * the database so they are easy to test and to read next to the PRD.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { commissionOf } from "../../lib/pricing.ts";

const HOUR_MS = 3_600_000;

// ── The charge ────────────────────────────────────────────────────────────

export type ChargeParts = { rentPaise: number; serviceFeePaise: number; deliveryFeePaise: number; depositPaise: number };

/** One payment covers rent, the renter's 10% service fee, any delivery fee and the refundable deposit. */
export const chargeOf = (booking: ChargeParts) => booking.rentPaise + booking.serviceFeePaise + booking.deliveryFeePaise + booking.depositPaise;

/** What the owner is sent through Route: the rent less GearLoop's 5% commission. */
export const ownerShareOf = (rentPaise: number) => rentPaise - commissionOf(rentPaise);

// ── The payment window ────────────────────────────────────────────────────

export type PayCheck = "ok" | "already_paid" | "window_closed" | "not_approved";

const PAID_OR_LATER = new Set(["paid", "picked_up", "returned", "completed", "disputed"]);

/** Paying is open only while the booking is approved and its 30-minute window hasn't run out. */
export function canPay(booking: { status: string; expiresAt: Date | null }, now = new Date()): PayCheck {
  if (PAID_OR_LATER.has(booking.status)) return "already_paid";
  if (booking.status === "expired") return "window_closed";
  if (booking.status !== "approved") return "not_approved";
  if (booking.expiresAt === null || booking.expiresAt <= now) return "window_closed";
  return "ok";
}

// ── Signatures ────────────────────────────────────────────────────────────

const hmacHex = (secret: string, data: string | Buffer) => createHmac("sha256", secret).update(data).digest("hex");

/** Constant-time comparison of two hex strings; false for anything that isn't the same length. */
function sameHex(expected: string, given: string): boolean {
  if (!/^[0-9a-f]+$/i.test(given) || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(given.toLowerCase(), "hex"));
}

/** Razorpay Checkout's handler signature: HMAC-SHA256 of "order_id|payment_id" with the key secret. */
export function checkoutSignatureIsValid(input: { orderId: string; paymentId: string; signature: string }, keySecret: string): boolean {
  return sameHex(hmacHex(keySecret, `${input.orderId}|${input.paymentId}`), input.signature);
}

/** X-Razorpay-Signature: HMAC-SHA256 of the raw request body (not re-serialised JSON) with the webhook secret. */
export function webhookSignatureIsValid(rawBody: Buffer, signature: string | undefined, webhookSecret: string): boolean {
  if (!signature) return false;
  return sameHex(hmacHex(webhookSecret, rawBody), signature);
}

// ── Cancellation refunds ──────────────────────────────────────────────────

/**
 * Hours from `now` until the pickup day starts in India. Bookings store a pickup day, not a time,
 * so the day's start (00:00 IST) is the conservative reading of "48 hours before pickup".
 */
export function hoursBeforePickup(pickupDay: string, now = new Date()): number {
  return (Date.parse(`${pickupDay}T00:00:00+05:30`) - now.getTime()) / HOUR_MS;
}

/** Share of the rent returned when the renter cancels (PRD): over 48 h: all; 24–48 h: half; under 24 h: none. */
export function renterRentRefundRate(hoursBefore: number): 1 | 0.5 | 0 {
  if (hoursBefore > 48) return 1;
  if (hoursBefore >= 24) return 0.5;
  return 0;
}

export type CancellationRefund = {
  /** Sent back to the renter's payment method. */
  refundPaise: number;
  /** The part of the rent the renter gets back. */
  rentRefundPaise: number;
  /** The rent nobody gives back; the owner earns it less commission. */
  keptRentPaise: number;
  /** What the owner ends up with (their Route transfer is cut to this). */
  ownerSharePaise: number;
  rate: 1 | 0.5 | 0;
};

/**
 * Refund for cancelling a paid booking before pickup (PRD business rules).
 * - Owner cancels: the renter gets everything back; the owner gets nothing (and a strike, elsewhere).
 * - Renter cancels: rent by the 48/24-hour rule; the deposit and any delivery fee always come back
 *   (nothing was delivered); GearLoop's service fee is kept.
 */
export function cancellationRefund(booking: ChargeParts, by: "renter" | "owner", hoursBefore: number): CancellationRefund {
  if (by === "owner") {
    return { refundPaise: chargeOf(booking), rentRefundPaise: booking.rentPaise, keptRentPaise: 0, ownerSharePaise: 0, rate: 1 };
  }
  const rate = renterRentRefundRate(hoursBefore);
  const rentRefundPaise = Math.round(booking.rentPaise * rate);
  const keptRentPaise = booking.rentPaise - rentRefundPaise;
  return {
    refundPaise: rentRefundPaise + booking.depositPaise + booking.deliveryFeePaise,
    rentRefundPaise,
    keptRentPaise,
    ownerSharePaise: ownerShareOf(keptRentPaise),
    rate,
  };
}

// ── Deposit ───────────────────────────────────────────────────────────────

/**
 * Splits the deposit once the return is settled: the owner keeps `ownerKeepsPaise` (a late fee, or
 * what the admin awards after a dispute), clamped to the deposit; the rest goes back to the renter.
 */
export function depositSplit(depositPaise: number, ownerKeepsPaise: number): { refundPaise: number; claimPaise: number } {
  const claimPaise = Math.min(depositPaise, Math.max(0, Math.round(ownerKeepsPaise)));
  return { refundPaise: depositPaise - claimPaise, claimPaise };
}
