/**
 * Booking payments with Razorpay test mode (ADR 0004 in the web repo; PRD FR-19 to FR-21).
 *
 * Every money movement is a row in `payments` with a unique idempotency key (charge:<booking>,
 * refund:cancel:<booking>, transfer:<booking>…), written inside the same transaction as the booking
 * change that causes it. Razorpay is called after that transaction commits (executePending): a
 * repeat finds the row already done, and a failed call leaves the row for the sweeper to retry.
 * The one exception is creating the order, which happens under the booking's lock so a double tap
 * on "Pay" can't open two orders.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { Prisma } from "../../generated/prisma/client.ts";
import { runInBackground } from "../../lib/background.ts";
import type { BookingStatus } from "../../generated/prisma/enums.ts";
import { prisma } from "../../lib/db.ts";
import { fromDbDate } from "../../lib/dates.ts";
import { HttpError } from "../../lib/http-error.ts";
import { isUuid } from "../../lib/validate.ts";
import { expireStaleBookings, getBooking } from "../bookings/bookings.service.ts";
import {
  canPay,
  cancellationRefund,
  chargeOf,
  checkoutSignatureIsValid,
  depositSplit,
  hoursBeforePickup,
  ownerShareOf,
  webhookSignatureIsValid,
} from "./payment-rules.ts";
import { type Razorpay, razorpay, RazorpayError } from "./razorpay.ts";

type Tx = Prisma.TransactionClient;

const bookingNotFound = () => new HttpError(404, "NOT_FOUND", "Booking not found.");

/** Razorpay calls under a lock need longer than Prisma's 5-second default. */
const TX_OPTIONS = { timeout: 20_000, maxWait: 5_000 };

/**
 * Wait before each retry of a failed refund or transfer, by tries so far. Spread over about four days:
 * a refund larger than the account's balance can only go once a settlement tops the balance up.
 */
export const RETRY_AFTER_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000, 24 * 3_600_000, 48 * 3_600_000];
/** Failed Razorpay tries per refund or transfer before it is marked failed and flagged for support. */
export const MAX_ATTEMPTS = RETRY_AFTER_MS.length;

/** A transfer can't go out until the owner has a Route linked account; not an error worth logging. */
class AwaitingLinkedAccount extends Error {}

const bookingForPayment = {
  id: true,
  code: true,
  status: true,
  renterId: true,
  ownerId: true,
  startDate: true,
  expiresAt: true,
  rentPaise: true,
  serviceFeePaise: true,
  deliveryFeePaise: true,
  depositPaise: true,
  lateFeePaise: true,
} satisfies Prisma.BookingSelect;

type PaymentBooking = Prisma.BookingGetPayload<{ select: typeof bookingForPayment }>;

async function lockBooking(tx: Tx, id: string): Promise<PaymentBooking | null> {
  await tx.$queryRaw`SELECT 1 FROM bookings WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.booking.findUnique({ where: { id }, select: bookingForPayment });
}

// ── Starting a payment ────────────────────────────────────────────────────

export type CheckoutOrder = {
  orderId: string;
  amountPaise: number;
  currency: "INR";
  /** Public key id for Razorpay Checkout. The secret never leaves the API. */
  keyId: string;
  /** When the payment window closes; Checkout's `timeout` should end then. */
  expiresAt: string;
  bookingCode: string;
};

/**
 * POST /bookings/:id/pay. Renter only, while the booking is approved and inside its 30-minute
 * window. Creates a Razorpay order for the booking's own quote, or returns the open one.
 */
export async function startPayment(bookingId: string, renterId: string): Promise<CheckoutOrder> {
  if (!isUuid(bookingId)) throw bookingNotFound();
  const rp = razorpay();
  await expireStaleBookings({ id: bookingId });

  // Checks and the charge row under the booking's lock; the Razorpay call after it, so a slow
  // Razorpay never holds the lock or a database connection.
  const claim = await prisma.$transaction(async (tx) => {
    const booking = await lockBooking(tx, bookingId);
    if (!booking || (booking.renterId !== renterId && booking.ownerId !== renterId)) throw bookingNotFound();
    if (booking.renterId !== renterId) throw new HttpError(403, "FORBIDDEN", "Only the renter can pay for this booking.");
    const open = await tx.payment.findFirst({ where: { bookingId, kind: "charge" }, select: { id: true, razorpayOrderId: true, amountPaise: true, status: true } });
    // Paid, waiting for Razorpay to capture it: paying again would charge twice.
    if (open?.status === "pending") throw new HttpError(409, "PAYMENT_PROCESSING", "Your payment is being confirmed. This page updates once it's done.");
    if (open?.status === "failed") {
      throw new HttpError(409, "PAYMENT_UNDER_REVIEW", "Your last payment didn't match this booking and is being refunded. Contact support before paying again.");
    }
    assertCanPay(booking);
    // The owner or listing may have gone since the request was accepted.
    const parties = await tx.booking.findUniqueOrThrow({
      where: { id: bookingId },
      select: { owner: { select: { blockedAt: true, deletedAt: true } }, item: { select: { status: true, deletedAt: true } } },
    });
    if (parties.owner.blockedAt !== null || parties.owner.deletedAt !== null) {
      throw new HttpError(409, "OWNER_UNAVAILABLE", "This owner's account is no longer active, so the booking can't be paid.");
    }
    if (parties.item.deletedAt !== null || (parties.item.status !== "live" && parties.item.status !== "paused")) {
      throw new HttpError(409, "ITEM_UNAVAILABLE", "This listing can't be rented right now.");
    }
    const row = open ?? (await tx.payment.create({
      data: { bookingId, kind: "charge", amountPaise: chargeOf(booking), status: "created", idempotencyKey: `charge:${bookingId}` },
      select: { id: true, razorpayOrderId: true, amountPaise: true, status: true },
    }));
    return { rowId: row.id, orderId: row.razorpayOrderId, amountPaise: row.amountPaise, code: booking.code, expiresAt: (booking.expiresAt ?? new Date()).toISOString() };
  });
  const answer = (orderId: string): CheckoutOrder => ({ orderId, amountPaise: claim.amountPaise, currency: "INR", keyId: rp.keyId, expiresAt: claim.expiresAt, bookingCode: claim.code });
  if (claim.orderId) return answer(claim.orderId);

  const order = await rp.gateway.createOrder({ amountPaise: claim.amountPaise, receipt: claim.code, notes: { booking_id: bookingId, booking_code: claim.code } });
  if (order.amount !== claim.amountPaise) throw new HttpError(502, "PAYMENT_PROVIDER_ERROR", "The payment service returned a different amount. Try again.");
  // Two taps at once may both create an order: the first one saved wins and both get it.
  await prisma.payment.updateMany({ where: { id: claim.rowId, razorpayOrderId: null }, data: { razorpayOrderId: order.id } });
  const saved = await prisma.payment.findUniqueOrThrow({ where: { id: claim.rowId }, select: { razorpayOrderId: true } });
  return answer(saved.razorpayOrderId ?? order.id);
}

function assertCanPay(booking: PaymentBooking) {
  switch (canPay(booking)) {
    case "ok":
      return;
    case "already_paid":
      throw new HttpError(409, "ALREADY_PAID", "This booking is already paid.");
    case "window_closed":
      throw new HttpError(409, "PAYMENT_WINDOW_CLOSED", "The 30 minutes to pay have run out, so the dates were released. Send a new request.");
    case "not_approved":
      throw new HttpError(409, "INVALID_TRANSITION", `This booking is ${booking.status.replace("_", " ")}. You can pay only after the owner accepts it.`);
  }
}

// ── Confirming a payment ──────────────────────────────────────────────────

export type ConfirmOutcome = "paid" | "already" | "duplicate_refund" | "late_refund" | "unknown_order" | "amount_mismatch";

/**
 * Marks the charge captured and the booking paid. Called by checkout verification and by the
 * webhook, in either order and any number of times: only the first call changes anything.
 * A payment that lands after the booking expired or was cancelled is refunded in full.
 */
export async function confirmPayment(input: { orderId: string; paymentId: string; amountPaise?: number }): Promise<ConfirmOutcome> {
  const head = await prisma.payment.findUnique({ where: { razorpayOrderId: input.orderId }, select: { bookingId: true } });
  if (!head) return "unknown_order";

  const outcome = await prisma.$transaction(async (tx): Promise<ConfirmOutcome> => {
    const booking = await lockBooking(tx, head.bookingId);
    if (!booking) return "unknown_order";
    const charge = await tx.payment.findUniqueOrThrow({ where: { razorpayOrderId: input.orderId } });
    if (charge.status === "succeeded") {
      if (charge.razorpayPaymentId === input.paymentId) return "already";
      // A second payment on the same order (two tabs, a retry): give it back. Its own payment id is on
      // the row, so executeRow refunds that payment rather than the booking's charge.
      await tx.payment.createMany({
        data: [
          {
            bookingId: booking.id,
            kind: "refund",
            amountPaise: input.amountPaise ?? charge.amountPaise,
            razorpayPaymentId: input.paymentId,
            idempotencyKey: `refund:duplicate:${input.paymentId}`,
            note: "a second payment for the same booking",
          },
        ],
        skipDuplicates: true,
      });
      return "duplicate_refund";
    }
    if (charge.status === "failed") return "amount_mismatch";
    if (input.amountPaise !== undefined && input.amountPaise !== charge.amountPaise) {
      // Never keep money that doesn't match the booking: refund what was captured and stop further paying.
      const reason = `captured ${input.amountPaise} paise, expected ${charge.amountPaise}`;
      await tx.payment.update({ where: { id: charge.id }, data: { status: "failed", failureReason: reason } });
      await tx.payment.createMany({
        data: [{ bookingId: booking.id, kind: "refund", amountPaise: input.amountPaise, razorpayPaymentId: input.paymentId, idempotencyKey: `refund:mismatch:${input.paymentId}`, note: reason }],
        skipDuplicates: true,
      });
      console.error(`booking ${booking.code}: ${reason}; refunding payment ${input.paymentId}`);
      return "amount_mismatch";
    }
    await tx.payment.update({ where: { id: charge.id }, data: { status: "succeeded", razorpayPaymentId: input.paymentId, failureReason: null } });

    if (booking.status === "approved") {
      await tx.booking.update({ where: { id: booking.id }, data: { status: "paid", paidAt: new Date(), expiresAt: null } });
      await tx.bookingEvent.create({ data: { bookingId: booking.id, actorId: null, fromStatus: "approved", toStatus: "paid", note: "paid" } });
      const share = ownerShareOf(booking.rentPaise);
      if (share > 0) {
        await tx.payment.create({
          data: { bookingId: booking.id, kind: "owner_transfer", amountPaise: share, onHold: true, idempotencyKey: `transfer:${booking.id}`, note: "rent less commission, held until return" },
        });
      }
      return "paid";
    }

    // Paid too late (the window ran out, or someone cancelled meanwhile): give it all back.
    await tx.payment.create({
      data: { bookingId: booking.id, kind: "refund", amountPaise: charge.amountPaise, idempotencyKey: `refund:late:${booking.id}`, note: `paid after the booking was ${booking.status}` },
    });
    return "late_refund";
  }, TX_OPTIONS);

  // Transfers and refunds go to Razorpay after the answer; the sweeper retries failures.
  if (outcome === "paid" || outcome === "late_refund" || outcome === "duplicate_refund" || outcome === "amount_mismatch") {
    runInBackground("payment follow-up", () => executePending(head.bookingId));
  }
  return outcome;
}

export const verifyCheckoutSchema = z.object({
  razorpayOrderId: z.string().trim().min(1).max(64),
  razorpayPaymentId: z.string().trim().min(1).max(64),
  razorpaySignature: z.string().trim().min(1).max(128),
});

/**
 * POST /bookings/:id/pay/verify, with what Razorpay Checkout's handler returned. The signature proves
 * Razorpay made this payment for this order; the website shows "paid" only after this answers.
 */
export async function verifyCheckout(bookingId: string, renterId: string, input: z.output<typeof verifyCheckoutSchema>) {
  if (!isUuid(bookingId)) throw bookingNotFound();
  const rp = razorpay();
  const charge = await prisma.payment.findFirst({
    where: { bookingId, kind: "charge", razorpayOrderId: input.razorpayOrderId, booking: { renterId } },
    select: { id: true },
  });
  if (!charge) throw bookingNotFound();
  const valid = checkoutSignatureIsValid({ orderId: input.razorpayOrderId, paymentId: input.razorpayPaymentId, signature: input.razorpaySignature }, rp.keySecret);
  if (!valid) throw new HttpError(400, "INVALID_SIGNATURE", "We couldn't confirm this payment. If money left your account, it will be refunded.");
  // The signature proves an authorisation, not a capture. Until Razorpay has captured the money, the
  // booking stays approved and the payment.captured webhook confirms it.
  const { status } = await rp.gateway.fetchPayment(input.razorpayPaymentId);
  if (status === "authorized") {
    // Remembered as "processing": no second Pay button, and expiry waits a while for the capture.
    await prisma.payment.updateMany({ where: { id: charge.id, status: "created" }, data: { status: "pending", razorpayPaymentId: input.razorpayPaymentId } });
  }
  if (status !== "captured") return getBooking(bookingId, renterId);
  const outcome = await confirmPayment({ orderId: input.razorpayOrderId, paymentId: input.razorpayPaymentId });
  if (outcome === "amount_mismatch") throw new HttpError(409, "AMOUNT_MISMATCH", "The amount paid doesn't match this booking. It will be refunded; contact support.");
  if (outcome === "late_refund") {
    throw new HttpError(409, "PAYMENT_WINDOW_CLOSED", "This payment arrived after the 30 minutes ran out, so the dates were released. It will be refunded in full.");
  }
  return getBooking(bookingId, renterId);
}

// ── Webhooks ──────────────────────────────────────────────────────────────

const entity = <S extends z.ZodType>(shape: S) => z.object({ entity: shape }).optional();
const notes = z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional();

const webhookBody = z.object({
  event: z.string(),
  payload: z
    .object({
      payment: entity(z.object({ id: z.string(), order_id: z.string().nullable().optional(), amount: z.number().optional(), error_description: z.string().nullable().optional() })),
      order: entity(z.object({ id: z.string() })),
      refund: entity(z.object({ id: z.string(), payment_id: z.string().optional(), notes })),
    })
    .default({}),
});

type WebhookBody = z.output<typeof webhookBody>;

/**
 * POST /payments/razorpay/webhook. The signature is checked on the raw body. Each event is stored by
 * Razorpay's event id first; a repeat of one already handled answers 200 and changes nothing.
 * A failure answers 500 so Razorpay delivers it again.
 */
export async function handleWebhook(rawBody: Buffer, signature: string | undefined, eventId: string | undefined): Promise<{ duplicate: boolean }> {
  const rp = razorpay();
  if (!webhookSignatureIsValid(rawBody, signature, rp.webhookSecret)) throw new HttpError(400, "INVALID_SIGNATURE", "Webhook signature doesn't match.");

  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new HttpError(400, "VALIDATION_FAILED", "Webhook body isn't JSON.");
  }
  const parsed = webhookBody.safeParse(json);
  if (!parsed.success) throw new HttpError(400, "VALIDATION_FAILED", "Webhook body isn't a Razorpay event.");
  const body = parsed.data;
  // Razorpay sends X-Razorpay-Event-Id; without it, the same body is the same event.
  const id = eventId?.trim() || `sha256:${createHash("sha256").update(rawBody).digest("hex")}`;

  // Stored without the payer's details: the parsed payload keeps only ids, amounts and our notes,
  // dropping Razorpay's email, contact, card, vpa and bank fields.
  const kept = { ...(json as Record<string, unknown>), payload: body.payload };
  await prisma.webhookEvent.createMany({ data: [{ id, event: body.event, payload: kept as Prisma.InputJsonValue }], skipDuplicates: true });
  const stored = await prisma.webhookEvent.findUniqueOrThrow({ where: { id }, select: { processedAt: true } });
  if (stored.processedAt !== null) return { duplicate: true };

  await applyEvent(body);
  await prisma.webhookEvent.update({ where: { id }, data: { processedAt: new Date() } });
  return { duplicate: false };
}

async function applyEvent(body: WebhookBody) {
  const payment = body.payload.payment?.entity;
  const refund = body.payload.refund?.entity;
  switch (body.event) {
    case "payment.captured":
    case "order.paid": {
      const orderId = body.payload.order?.entity.id ?? payment?.order_id;
      if (!payment || !orderId) return;
      await confirmPayment({ orderId, paymentId: payment.id, ...(payment.amount !== undefined && { amountPaise: payment.amount }) });
      return;
    }
    case "payment.failed": {
      if (!payment?.order_id) return;
      // The order stays open: Checkout lets the renter try again inside the window.
      const failureReason = payment.error_description ?? "payment failed";
      await prisma.payment.updateMany({ where: { razorpayOrderId: payment.order_id, status: "created" }, data: { failureReason } });
      // The payment we were waiting to capture failed: paying is open again.
      await prisma.payment.updateMany({
        where: { razorpayOrderId: payment.order_id, status: "pending", razorpayPaymentId: payment.id },
        data: { status: "created", razorpayPaymentId: null, failureReason },
      });
      return;
    }
    case "refund.processed":
    case "refund.failed": {
      if (!refund) return;
      const rowId = refund.notes && !Array.isArray(refund.notes) ? refund.notes.gearloop_payment_id : undefined;
      // By our row id (in the refund's notes) too, in case this arrives before the refund id was saved.
      const where: Prisma.PaymentWhereInput = {
        kind: { in: ["refund", "deposit_refund"] },
        OR: [{ razorpayRefundId: refund.id }, ...(typeof rowId === "string" && isUuid(rowId) ? [{ id: rowId }] : [])],
      };
      if (body.event === "refund.processed") {
        await prisma.payment.updateMany({ where, data: { status: "succeeded", razorpayRefundId: refund.id } });
        return;
      }
      // Failed at Razorpay (e.g. the bank refused it): try again from scratch, up to MAX_ATTEMPTS.
      for (const row of await prisma.payment.findMany({ where, select: { id: true, attempts: true, idempotencyKey: true } })) {
        await recordFailure(row, `refund ${refund.id} failed at Razorpay`, { razorpayRefundId: null, status: "created", refundRound: { increment: 1 } });
      }
      return;
    }
    default:
      return;
  }
}

// ── Carrying out refunds and transfers ────────────────────────────────────

/**
 * Sends every refund and transfer this booking still owes to Razorpay. Safe to call any number of
 * times; a failed call is recorded on the row and retried by the sweeper. Never throws.
 */
export async function executePending(bookingId: string): Promise<void> {
  const charge = await prisma.payment.findFirst({ where: { bookingId, kind: "charge", status: "succeeded" }, select: { razorpayPaymentId: true } });
  const paymentId = charge?.razorpayPaymentId ?? null;
  const rows = await prisma.payment.findMany({
    where: { bookingId, kind: { not: "charge" }, OR: [{ status: "created" }, { kind: "owner_transfer", status: "pending", onHold: false }] },
    orderBy: { createdAt: "asc" },
    include: { booking: { select: { code: true, owner: { select: { razorpayAccountId: true } } } } },
  });
  for (const row of rows) {
    // A refund of a duplicate or mismatched payment carries its own payment id; the rest need the charge.
    const source = row.razorpayPaymentId ?? paymentId;
    if (!source) continue;
    try {
      await executeRow(row, source);
    } catch (error) {
      const reason = error instanceof RazorpayError ? error.detail : error instanceof Error ? error.message : String(error);
      if (error instanceof AwaitingLinkedAccount) {
        if (row.failureReason !== reason) await prisma.payment.update({ where: { id: row.id }, data: { failureReason: reason } });
        continue;
      }
      await recordFailure(row, reason);
    }
  }
}

/** One more failed try: the row stays due for the sweeper until MAX_ATTEMPTS, then it needs support. */
async function recordFailure(row: { id: string; attempts: number; idempotencyKey: string }, reason: string, extra: Prisma.PaymentUpdateInput = {}) {
  const attempts = row.attempts + 1;
  const giveUp = attempts >= MAX_ATTEMPTS;
  if (giveUp) console.error(`payment ${row.idempotencyKey} NEEDS SUPPORT after ${attempts} failed tries:`, reason);
  else console.error(`payment ${row.idempotencyKey} failed (try ${attempts} of ${MAX_ATTEMPTS}):`, reason);
  await prisma.payment.update({
    where: { id: row.id },
    data: { ...extra, attempts, failureReason: reason.slice(0, 500), ...(giveUp && { status: "failed" as const }) },
  });
}

type PendingRow = Prisma.PaymentGetPayload<{ include: { booking: { select: { code: true; owner: { select: { razorpayAccountId: true } } } } } }>;

async function executeRow(row: PendingRow, paymentId: string) {
  const rp = razorpay();
  const tags = { gearloop_payment_id: row.id, booking_code: row.booking.code };

  if (row.kind === "refund" || row.kind === "deposit_refund") {
    if (row.status !== "created") return;
    // A duplicate payment carries its own id; every other refund comes out of the booking's charge.
    // Same key and receipt for every try of one round (a lost answer is replayed, never doubled); a new
    // round after refund.failed is a new refund, since Razorpay rejects a reused receipt.
    const key = row.refundRound === 0 ? row.id : `${row.id}-r${row.refundRound}`;
    const refund = await rp.gateway.refund(row.razorpayPaymentId ?? paymentId, { amountPaise: row.amountPaise, receipt: key, notes: tags, idempotencyKey: key });
    // Only while still "created": the refund.processed webhook may already have marked it done.
    await prisma.payment.updateMany({
      where: { id: row.id, status: "created" },
      data: { razorpayRefundId: refund.id, status: refund.status === "processed" ? "succeeded" : "pending", failureReason: null },
    });
    return;
  }

  const account = row.razorpayAccountId ?? row.booking.owner.razorpayAccountId ?? (rp.route === "mock" ? "acc_mock_demo" : null);
  if (!account) throw new AwaitingLinkedAccount("the owner has no Razorpay linked account yet");

  if (row.kind === "deposit_claim") {
    if (row.status !== "created") return;
    const transfer = await transferOnce(rp, paymentId, row.id, { account, amountPaise: row.amountPaise, onHold: false, notes: tags });
    await prisma.payment.update({ where: { id: row.id }, data: { razorpayTransferId: transfer.id, razorpayAccountId: account, status: "succeeded", releasedAt: new Date(), failureReason: null } });
    return;
  }

  // owner_transfer: send (held), take back what a cancellation cut, then release when no longer held.
  let transferId = row.razorpayTransferId;
  if (transferId === null) {
    const transfer = await transferOnce(rp, paymentId, row.id, { account, amountPaise: row.amountPaise, onHold: row.onHold, notes: tags });
    transferId = transfer.id;
    await prisma.payment.update({ where: { id: row.id }, data: { razorpayTransferId: transferId, razorpayAccountId: account, status: "pending", failureReason: null } });
  }
  if (row.reversedPaise > 0 && row.razorpayReversalId === null) {
    const reversal = await rp.gateway.reverseTransfer(transferId, row.reversedPaise);
    await prisma.payment.update({ where: { id: row.id }, data: { razorpayReversalId: reversal.id } });
  }
  if (!row.onHold) {
    if (row.amountPaise - row.reversedPaise > 0) {
      await rp.gateway.releaseTransfer(transferId);
      await prisma.payment.update({ where: { id: row.id }, data: { status: "succeeded", releasedAt: new Date(), failureReason: null } });
    } else {
      await prisma.payment.update({ where: { id: row.id }, data: { status: "reversed", failureReason: null } });
    }
  }
}

/**
 * Sends a transfer unless an earlier try already did: a timed-out call may have gone through, and
 * Route transfers have no idempotency key, so look for ours (by the row id in its notes) first.
 */
async function transferOnce(rp: Razorpay, paymentId: string, rowId: string, input: Parameters<Razorpay["gateway"]["transfer"]>[1]) {
  return (await rp.gateway.findTransfer(paymentId, rowId)) ?? rp.gateway.transfer(paymentId, input);
}

// ── Cancellation, return and deposit ──────────────────────────────────────

/**
 * Inside the cancel transaction of a paid booking (booking row already locked): records the
 * renter's refund and cuts the owner's transfer to what they keep. Call executePending after commit.
 */
export async function planCancellationRefund(tx: Tx, bookingId: string, by: "renter" | "owner", now = new Date()) {
  const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: bookingForPayment });
  const refund = cancellationRefund(booking, by, hoursBeforePickup(fromDbDate(booking.startDate), now));
  const hours = Math.max(0, Math.floor(hoursBeforePickup(fromDbDate(booking.startDate), now)));
  if (refund.refundPaise > 0) {
    await tx.payment.create({
      data: {
        bookingId,
        kind: "refund",
        amountPaise: refund.refundPaise,
        idempotencyKey: `refund:cancel:${bookingId}`,
        note: by === "owner" ? "owner cancelled: full refund" : `renter cancelled ${hours}h before pickup: ${refund.rate * 100}% of rent, deposit and delivery refunded`,
      },
    });
  }
  const transfer = await tx.payment.findUnique({ where: { idempotencyKey: `transfer:${bookingId}` } });
  if (transfer && transfer.status !== "reversed") {
    const keep = Math.min(refund.ownerSharePaise, transfer.amountPaise);
    if (transfer.razorpayTransferId === null) {
      // Never sent: just send the smaller amount, or nothing.
      await tx.payment.update({
        where: { id: transfer.id },
        data: keep > 0 ? { amountPaise: keep, onHold: false, note: "owner's share after cancellation" } : { status: "reversed", onHold: false, note: "cancelled before the transfer was sent" },
      });
    } else {
      await tx.payment.update({ where: { id: transfer.id }, data: { reversedPaise: transfer.amountPaise - keep, onHold: false, note: "owner's share after cancellation" } });
    }
  }
  return refund;
}

/** The return is confirmed: let the owner's held transfer settle (rent less commission). */
export async function releaseOwnerPayout(bookingId: string): Promise<void> {
  await prisma.payment.updateMany({ where: { idempotencyKey: `transfer:${bookingId}`, onHold: true, status: { in: ["created", "pending"] } }, data: { onHold: false } });
  await executePending(bookingId);
}

const SETTLED_DEPOSIT: BookingStatus[] = ["returned", "completed", "disputed"];

/**
 * Settles the deposit after the return: on completion the owner keeps any late fee; after a
 * dispute the admin sets `ownerKeepsPaise` (a partial refund). The rest goes back to the renter.
 * Runs once per booking; a second call returns the first split.
 */
export async function settleDeposit(bookingId: string, input: { ownerKeepsPaise?: number; note?: string } = {}) {
  if (!isUuid(bookingId)) throw bookingNotFound();
  const split = await prisma.$transaction(async (tx) => {
    const booking = await lockBooking(tx, bookingId);
    if (!booking) throw bookingNotFound();
    if (!SETTLED_DEPOSIT.includes(booking.status)) throw new HttpError(409, "INVALID_TRANSITION", "The deposit is settled only after the return.");
    const existing = await tx.payment.findMany({ where: { bookingId, kind: { in: ["deposit_refund", "deposit_claim"] } }, select: { kind: true, amountPaise: true } });
    if (existing.length > 0) {
      const amountOf = (kind: string) => existing.find((row) => row.kind === kind)?.amountPaise ?? 0;
      return { refundPaise: amountOf("deposit_refund"), claimPaise: amountOf("deposit_claim") };
    }
    const result = depositSplit(booking.depositPaise, input.ownerKeepsPaise ?? booking.lateFeePaise);
    const note = input.note ?? null;
    if (result.refundPaise > 0) {
      await tx.payment.create({ data: { bookingId, kind: "deposit_refund", amountPaise: result.refundPaise, idempotencyKey: `deposit_refund:${bookingId}`, note } });
    }
    if (result.claimPaise > 0) {
      await tx.payment.create({ data: { bookingId, kind: "deposit_claim", amountPaise: result.claimPaise, idempotencyKey: `deposit_claim:${bookingId}`, note } });
    }
    return result;
  });
  await executePending(bookingId);
  return split;
}

// ── What the booking page shows ───────────────────────────────────────────

const REFUND_STATE = { created: "processing", pending: "processing", succeeded: "refunded", failed: "failed", reversed: "failed" } as const;
/** "retrying" once a try has failed and another is due; "failed" means support has to step in. */
const refundState = (row: { status: keyof typeof REFUND_STATE; attempts: number }) => (row.status === "created" && row.attempts > 0 ? "retrying" : REFUND_STATE[row.status]);
const PAYOUT_STATE = { created: "scheduled", pending: "held", succeeded: "released", failed: "failed", reversed: "reversed" } as const;

/** Payment state for GET /bookings/:id: the renter sees refunds, the owner their payout. */
export async function paymentSummary(bookingId: string, role: "renter" | "owner") {
  const rows = await prisma.payment.findMany({
    where: { bookingId },
    orderBy: { createdAt: "asc" },
    select: { kind: true, status: true, amountPaise: true, reversedPaise: true, onHold: true, note: true, failureReason: true, attempts: true, idempotencyKey: true },
  });
  const charge = rows.find((row) => row.kind === "charge");
  // Paid after the booking expired or was cancelled: the money came in but goes straight back.
  const lateRefund = rows.find((row) => row.idempotencyKey === `refund:late:${bookingId}`);
  const payout = rows.find((row) => row.kind === "owner_transfer");
  return {
    /**
     * "unpaid" until the API has confirmed the payment, whatever the browser saw; "processing" while Razorpay
     * captures it; "refunding" / "refunded" when it arrived too late and is given back in full, "refund_failed"
     * when that refund gave up after every retry and support has to send it.
     */
    status: lateRefund
      ? lateRefund.status === "succeeded"
        ? "refunded"
        : lateRefund.status === "failed"
          ? "refund_failed"
          : "refunding"
      : charge?.status === "succeeded"
        ? "paid"
        : charge?.status === "pending"
          ? "processing"
          : "unpaid",
    paidPaise: charge?.status === "succeeded" ? charge.amountPaise : 0,
    refunds:
      role === "renter"
        ? rows
            .filter((row) => row.kind === "refund" || row.kind === "deposit_refund")
            .map((row) => ({ kind: row.kind === "deposit_refund" ? "deposit" : "booking", amountPaise: row.amountPaise, status: refundState(row), failedAttempts: row.attempts, note: row.note }))
        : [],
    payout:
      role === "owner" && payout
        ? { amountPaise: payout.amountPaise - payout.reversedPaise, status: payout.status === "pending" && !payout.onHold ? "releasing" : PAYOUT_STATE[payout.status] }
        : null,
  };
}

// ── Sweeper ───────────────────────────────────────────────────────────────

/**
 * Retries refunds and transfers whose Razorpay call failed or was interrupted, each once its wait in
 * RETRY_AFTER_MS has passed. `olderThanMs` replaces the waits with one fixed age (tests).
 */
export async function retryPendingPayments(olderThanMs?: number): Promise<number> {
  const now = Date.now();
  const isDue: Prisma.PaymentWhereInput =
    olderThanMs === undefined
      ? { OR: RETRY_AFTER_MS.map((wait, attempts) => ({ attempts, updatedAt: { lte: new Date(now - wait) } })) }
      : { updatedAt: { lte: new Date(now - olderThanMs) } };
  // With live Route, transfers wait (quietly) until the owner has a linked account; then they go.
  const waitingForAccount: Prisma.PaymentWhereInput | null =
    razorpay().route === "live" ? { kind: { in: ["owner_transfer", "deposit_claim"] }, razorpayAccountId: null, booking: { owner: { razorpayAccountId: null } } } : null;
  const due = await prisma.payment.findMany({
    where: {
      kind: { not: "charge" },
      AND: [isDue, { OR: [{ status: "created" }, { kind: "owner_transfer", status: "pending", onHold: false }] }],
      ...(waitingForAccount && { NOT: waitingForAccount }),
    },
    distinct: ["bookingId"],
    select: { bookingId: true },
    take: 100,
  });
  for (const { bookingId } of due) await executePending(bookingId);
  return due.length;
}

/**
 * Asks Razorpay about charges nobody confirmed (the renter closed the page after paying and the webhook
 * didn't arrive) once their window is about to close or has closed. A captured payment goes through
 * confirmPayment: the booking is paid, or the money is refunded if it came too late. A payment we
 * were waiting to capture that failed reopens paying, as the payment.failed webhook would.
 *
 * Expired or cancelled bookings are checked every sweep for their first hour, then hourly (by the
 * charge's updatedAt, touched on each check) for two days, so a server that slept or was down
 * still finds the payment.
 */
export async function reconcileCharges(now = new Date()): Promise<number> {
  const rp = razorpay();
  const HOUR = 3_600_000;
  const ended = { status: { in: ["expired", "cancelled"] } } satisfies Prisma.BookingWhereInput;
  const charges = await prisma.payment.findMany({
    where: {
      kind: "charge",
      status: { in: ["created", "pending"] },
      razorpayOrderId: { not: null },
      createdAt: { gte: new Date(now.getTime() - 2 * 24 * HOUR) },
      OR: [
        { booking: { status: "approved", expiresAt: { lte: new Date(now.getTime() + 5 * 60_000) } } },
        { booking: { ...ended, updatedAt: { gte: new Date(now.getTime() - HOUR) } } },
        { booking: ended, updatedAt: { lte: new Date(now.getTime() - HOUR) } },
      ],
    },
    select: { id: true, razorpayOrderId: true, status: true, razorpayPaymentId: true },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  let confirmed = 0;
  for (const charge of charges) {
    const orderId = charge.razorpayOrderId;
    if (orderId === null) continue;
    try {
      const payments = await rp.gateway.orderPayments(orderId);
      for (const payment of payments) {
        if (payment.status !== "captured") continue;
        await confirmPayment({ orderId, paymentId: payment.id, amountPaise: payment.amount });
        confirmed += 1;
      }
      const awaited = charge.status === "pending" ? payments.find((payment) => payment.id === charge.razorpayPaymentId) : undefined;
      if (awaited?.status === "failed") {
        await prisma.payment.updateMany({
          where: { id: charge.id, status: "pending", razorpayPaymentId: awaited.id },
          data: { status: "created", razorpayPaymentId: null, failureReason: "payment failed" },
        });
      }
      // Checked: the hourly re-check counts from now.
      await prisma.payment.updateMany({ where: { id: charge.id, status: { in: ["created", "pending"] } }, data: { updatedAt: now } });
    } catch (error) {
      console.error(`checking order ${orderId} with Razorpay failed:`, error);
    }
  }
  return confirmed;
}

/** Every 5 minutes while the server runs, if payments are configured. Returns a stop function. */
export function startPaymentSweeper(everyMs = 5 * 60_000): () => void {
  const timer = setInterval(() => {
    // Independent: a failed reconcile mustn't hold up due refunds, or the other way round.
    const report = (what: string) => (error: unknown) => {
      if (error instanceof HttpError && error.code === "PAYMENTS_UNAVAILABLE") return;
      console.error(`payment ${what} sweep failed:`, error);
    };
    reconcileCharges().catch(report("reconcile"));
    retryPendingPayments().catch(report("retry"));
  }, everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
