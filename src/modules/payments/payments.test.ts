/** Paying for bookings with Razorpay (a fake gateway), webhooks, refunds and owner transfers. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "@jest/globals";
import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../../app.ts";
import { settleBackground } from "../../lib/background.ts";
import { prisma } from "../../lib/db.ts";
import { testOutbox } from "../../lib/mailer.ts";
import { addDays, todayInKolkata } from "../../lib/dates.ts";
import { resetRateLimits } from "../../middlewares/rate-limit.ts";
import { issueRefreshToken, signAccessToken } from "../auth/tokens.ts";
import { expireStaleBookings } from "../bookings/bookings.service.ts";
import { confirmPayment, executePending, MAX_ATTEMPTS, reconcileCharges, releaseOwnerPayout, RETRY_AFTER_MS, retryPendingPayments, settleDeposit } from "./payments.service.ts";
import { type PaymentGateway, RazorpayError, useRazorpayForTests } from "./razorpay.ts";

const app = createApp();
const run = randomUUID().slice(0, 8);
const day = (n: number) => addDays(todayInKolkata(), n);
const api = (path: string) => `/api/v1${path}`;

const KEY_SECRET = "test_key_secret_for_payments";
const WEBHOOK_SECRET = "test_webhook_secret_for_payments";
const sign = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("hex");

// ── Fake Razorpay ─────────────────────────────────────────────────────────

type Call = { op: keyof PaymentGateway; args: unknown[] };
const calls: Call[] = [];
let failNext: keyof PaymentGateway | null = null;
/** The next call of this kind goes through at "Razorpay" but its answer is lost (a timeout). */
let loseNext: keyof PaymentGateway | null = null;
/** Payments "Razorpay" holds per order, for reconcileCharges (the webhook and verify never came). */
const paymentsByOrder = new Map<string, { id: string; status: string; amount: number }[]>();
/** Transfers "Razorpay" holds, by our row id in their notes. */
const transfersByRow = new Map<string, string>();
let seq = 0;
const next = (prefix: string) => `${prefix}_${run}${String((seq += 1)).padStart(4, "0")}`;

function record(op: keyof PaymentGateway, args: unknown[]) {
  calls.push({ op, args });
  if (failNext === op) {
    failNext = null;
    return Promise.reject(new Error(`fake ${op} failed`));
  }
  return Promise.resolve();
}

/** What fetchPayment answers; tests set "authorized" for a payment not captured yet. */
let paymentStatus = "captured";

const gateway: PaymentGateway = {
  // Not recorded: it only reads, and the call lists below are about money movements.
  fetchPayment: () => Promise.resolve({ status: paymentStatus }),
  createOrder: async (input) => {
    await record("createOrder", [input]);
    return { id: next("order"), amount: input.amountPaise };
  },
  refund: async (paymentId, input) => {
    await record("refund", [paymentId, input]);
    if (loseNext === "refund") {
      loseNext = null;
      throw new RazorpayError("Razorpay answered 400 BAD_REQUEST_ERROR: invalid request sent");
    }
    return { id: next("rfnd"), status: "pending" };
  },
  transfer: async (paymentId, input) => {
    await record("transfer", [paymentId, input]);
    const id = next("trf");
    const rowId = input.notes.gearloop_payment_id;
    if (rowId !== undefined) transfersByRow.set(rowId, id);
    if (loseNext === "transfer") {
      loseNext = null;
      throw new Error("fake transfer answer lost");
    }
    return { id };
  },
  // Not recorded, like fetchPayment: they only read.
  orderPayments: (orderId) => Promise.resolve(paymentsByOrder.get(orderId) ?? []),
  findTransfer: (_paymentId, rowId) => {
    const id = transfersByRow.get(rowId);
    return Promise.resolve(id === undefined ? null : { id });
  },
  releaseTransfer: async (transferId) => {
    await record("releaseTransfer", [transferId]);
  },
  reverseTransfer: async (transferId, amountPaise) => {
    await record("reverseTransfer", [transferId, amountPaise]);
    return { id: next("rvrsl") };
  },
};
const opsOf = () => calls.map((call) => call.op);

// ── Fixtures ──────────────────────────────────────────────────────────────

const users: Record<"owner" | "renter" | "stranger", { id: string; token: string }> = {
  owner: { id: "", token: "" },
  renter: { id: "", token: "" },
  stranger: { id: "", token: "" },
};
let groupId = "";
let categoryId = "";
let itemId = "";

const as = (who: keyof typeof users) => ({ Authorization: `Bearer ${users[who].token}` });
const errorOf = (res: request.Response) => z.object({ error: z.object({ code: z.string() }) }).parse(res.body).error.code;
/** Answers once the work the request left running (refunds, transfers, emails) has finished. */
async function post(who: keyof typeof users, path: string, body: object = {}) {
  const res = await request(app).post(api(path)).set(as(who)).send(body);
  await settleBackground();
  return res;
}

const orderBody = z.object({ orderId: z.string(), amountPaise: z.number(), currency: z.literal("INR"), keyId: z.string(), expiresAt: z.string(), bookingCode: z.string() });
const paymentBody = z.object({
  status: z.enum(["paid", "processing", "unpaid", "refunding", "refunded", "refund_failed"]),
  paidPaise: z.number(),
  refunds: z.array(z.object({ kind: z.string(), amountPaise: z.number(), status: z.string(), note: z.string().nullable() })),
  payout: z.object({ amountPaise: z.number(), status: z.string() }).nullable(),
});
const bookingBody = z.object({ id: z.uuid(), status: z.string(), allowedActions: z.array(z.string()), payment: paymentBody });
const viewAs = async (who: keyof typeof users, id: string) => bookingBody.parse((await request(app).get(api(`/bookings/${id}`)).set(as(who))).body);

// Rent 3 days × ₹800 = ₹2,400, fee ₹240, deposit ₹5,000 (pickup): ₹7,640.
const TOTAL = 764_000;
const OWNER_SHARE = 228_000;

/** A booking `daysAhead` days out, requested and approved: ready to pay. */
async function approvedBooking(daysAhead: number) {
  const created = await post("renter", "/bookings", { itemId, from: day(daysAhead), to: day(daysAhead + 3), handover: "pickup" });
  expect(created.status).toBe(201);
  const { id } = z.object({ id: z.uuid() }).parse(created.body);
  expect((await post("owner", `/bookings/${id}/approve`)).status).toBe(200);
  return id;
}

async function pay(id: string) {
  const res = await post("renter", `/bookings/${id}/pay`);
  expect(res.status).toBe(200);
  return orderBody.parse(res.body);
}

const checkoutOf = (orderId: string, paymentId = next("pay")) => ({
  razorpayOrderId: orderId,
  razorpayPaymentId: paymentId,
  razorpaySignature: sign(KEY_SECRET, `${orderId}|${paymentId}`),
});

/** Pays through Checkout and verification: the booking ends up paid. */
async function paidBooking(daysAhead: number) {
  const id = await approvedBooking(daysAhead);
  const order = await pay(id);
  const checkout = checkoutOf(order.orderId);
  expect((await post("renter", `/bookings/${id}/pay/verify`, checkout)).status).toBe(200);
  return { id, order, paymentId: checkout.razorpayPaymentId };
}

function webhook(body: object, { eventId = randomUUID(), secret = WEBHOOK_SECRET }: { eventId?: string | null; secret?: string } = {}) {
  const raw = JSON.stringify(body);
  const req = request(app).post(api("/payments/razorpay/webhook")).set("Content-Type", "application/json").set("X-Razorpay-Signature", sign(secret, raw));
  if (eventId !== null) void req.set("X-Razorpay-Event-Id", eventId);
  return req.send(raw).then(async (res) => {
    await settleBackground();
    return res;
  });
}

const captured = (orderId: string, paymentId: string, amount = TOTAL) => ({
  event: "payment.captured",
  payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, status: "captured" } } },
});

const rowsOf = (bookingId: string) => prisma.payment.findMany({ where: { bookingId }, orderBy: { createdAt: "asc" } });
const rowOf = (key: string) => prisma.payment.findUniqueOrThrow({ where: { idempotencyKey: key } });

beforeAll(async () => {
  const group = await prisma.categoryGroup.create({ data: { slug: `test-pay-group-${run}`, name: "Payment Test Group", position: 96 } });
  groupId = group.id;
  categoryId = (await prisma.category.create({ data: { groupId, slug: `test-pay-cat-${run}`, name: "Payment Test", specSchema: [] } })).id;
  for (const [index, who] of (Object.keys(users) as (keyof typeof users)[]).entries()) {
    const user = await prisma.user.create({
      data: {
        email: `test-pay-${who}-${run}@rentxplay.test`,
        name: `Pay ${who}`,
        phone: `+9197${run.replace(/\D/g, "").padEnd(4, "0").slice(0, 4)}${String(index).padStart(4, "0")}`,
        emailVerifiedAt: new Date(),
        ...(who === "owner" && { razorpayAccountId: `acc_test_${run}` }),
      },
    });
    users[who] = { id: user.id, token: await signAccessToken(user.id, "user", (await issueRefreshToken(user.id)).sessionId) };
  }
  itemId = (
    await prisma.item.create({
      data: {
        ownerId: users.owner.id,
        categoryId,
        slug: `test-pay-item-${run}`,
        title: `Test Payment Camera ${run}`,
        description: "A camera for payment tests.",
        condition: "good",
        price1dPaise: 100_000,
        price3dPaise: 80_000,
        price7dPaise: 60_000,
        depositPaise: 500_000,
        minDays: 1,
        maxDays: 14,
        area: "Satellite",
        lat: 23.0258,
        lng: 72.5244,
        status: "live",
      },
    })
  ).id;
});

beforeEach(() => {
  resetRateLimits();
  calls.length = 0;
  failNext = null;
  loseNext = null;
  paymentStatus = "captured";
  useRazorpayForTests({ keyId: "rzp_test_fake", keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET, route: "live", gateway });
});

afterAll(async () => {
  useRazorpayForTests(null);
  await settleBackground();
  const ids = Object.values(users).map((user) => user.id);
  const bookings = { OR: [{ renterId: { in: ids } }, { ownerId: { in: ids } }] };
  await prisma.payment.deleteMany({ where: { booking: bookings } });
  await prisma.webhookEvent.deleteMany({ where: { payload: { path: ["test_run"], equals: run } } });
  await prisma.booking.deleteMany({ where: bookings });
  await prisma.item.deleteMany({ where: { categoryId } });
  await prisma.category.deleteMany({ where: { id: categoryId } });
  await prisma.categoryGroup.deleteMany({ where: { id: groupId } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

// ── Tests ─────────────────────────────────────────────────────────────────

describe("starting a payment", () => {
  test("renter gets an order for the API's own quote; a repeat returns the same order", async () => {
    const id = await approvedBooking(10);
    expect((await viewAs("renter", id)).allowedActions).toEqual(["pay", "cancel"]);

    const order = await pay(id);
    expect(order).toMatchObject({ amountPaise: TOTAL, currency: "INR", keyId: "rzp_test_fake" });
    expect(calls).toEqual([{ op: "createOrder", args: [{ amountPaise: TOTAL, receipt: order.bookingCode, notes: { booking_id: id, booking_code: order.bookingCode } }] }]);

    const again = await pay(id);
    expect(again.orderId).toBe(order.orderId);
    expect(opsOf()).toEqual(["createOrder"]);

    // Two taps at once still open one order.
    calls.length = 0;
    const other = await approvedBooking(14);
    const [a, b] = await Promise.all([post("renter", `/bookings/${other}/pay`), post("renter", `/bookings/${other}/pay`)]);
    expect(orderBody.parse(a.body).orderId).toBe(orderBody.parse(b.body).orderId);
    expect(opsOf()).toEqual(["createOrder"]);
    expect((await viewAs("renter", id)).payment).toEqual({ status: "unpaid", paidPaise: 0, refunds: [], payout: null });
  });

  test("gates: login, renter only, approved only, inside the window, configured", async () => {
    const requested = z.object({ id: z.uuid() }).parse((await post("renter", "/bookings", { itemId, from: day(18), to: day(21), handover: "pickup" })).body).id;
    expect((await request(app).post(api(`/bookings/${requested}/pay`))).status).toBe(401);
    expect(errorOf(await post("renter", `/bookings/${requested}/pay`))).toBe("INVALID_TRANSITION");
    expect((await post("renter", "/bookings/not-a-uuid/pay")).status).toBe(404);

    const id = await approvedBooking(22);
    const byOwner = await post("owner", `/bookings/${id}/pay`);
    expect([byOwner.status, errorOf(byOwner)]).toEqual([403, "FORBIDDEN"]);
    expect((await post("stranger", `/bookings/${id}/pay`)).status).toBe(404);

    // The 30 minutes run out: the booking expires and paying is refused.
    await prisma.booking.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const late = await post("renter", `/bookings/${id}/pay`);
    expect([late.status, errorOf(late)]).toEqual([409, "PAYMENT_WINDOW_CLOSED"]);
    expect((await viewAs("renter", id)).status).toBe("expired");
    expect(calls).toHaveLength(0);

    useRazorpayForTests(null);
    if (!process.env.RAZORPAY_KEY_ID) {
      const off = await post("renter", `/bookings/${requested}/pay`);
      expect([off.status, errorOf(off)]).toEqual([503, "PAYMENTS_UNAVAILABLE"]);
    }
  });

  test("a provider error answers 502 and leaves no order behind", async () => {
    const id = await approvedBooking(26);
    failNext = "createOrder";
    const res = await post("renter", `/bookings/${id}/pay`);
    expect(res.status).toBeGreaterThanOrEqual(500); // the real client answers 502 PAYMENT_PROVIDER_ERROR
    // The charge row stays without an order; the next tap creates one on it.
    expect(await rowsOf(id)).toMatchObject([{ kind: "charge", razorpayOrderId: null }]);
    expect((await pay(id)).amountPaise).toBe(TOTAL);
    expect(await rowsOf(id)).toHaveLength(1);
  });

  test("an owner who was blocked, or a listing taken down, can't be paid", async () => {
    const id = await approvedBooking(180);
    await prisma.user.update({ where: { id: users.owner.id }, data: { blockedAt: new Date() } });
    try {
      const res = await post("renter", `/bookings/${id}/pay`);
      expect([res.status, errorOf(res)]).toEqual([409, "OWNER_UNAVAILABLE"]);
    } finally {
      await prisma.user.update({ where: { id: users.owner.id }, data: { blockedAt: null } });
    }
    await prisma.item.update({ where: { id: itemId }, data: { status: "rejected" } });
    try {
      const res = await post("renter", `/bookings/${id}/pay`);
      expect([res.status, errorOf(res)]).toEqual([409, "ITEM_UNAVAILABLE"]);
    } finally {
      await prisma.item.update({ where: { id: itemId }, data: { status: "live" } });
    }
    expect(await rowsOf(id)).toHaveLength(0);
  });

  test("once Checkout is open, expiry waits a grace period, and its email mentions a refund", async () => {
    const id = await approvedBooking(186);
    await pay(id);
    await prisma.booking.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await viewAs("renter", id)).status).toBe("approved");

    testOutbox.length = 0;
    await prisma.booking.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 16 * 60_000) } });
    expect((await viewAs("renter", id)).status).toBe("expired");
    await settleBackground();
    expect(testOutbox.at(-1)?.text).toMatch(/will be refunded/);

    // Never opened Checkout: no grace, and nothing to refund.
    const unpaid = await approvedBooking(192);
    testOutbox.length = 0;
    await prisma.booking.update({ where: { id: unpaid }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await viewAs("renter", unpaid)).status).toBe("expired");
    await settleBackground();
    expect(testOutbox.at(-1)?.text).toMatch(/haven't been charged/);
  });
});

describe("checkout verification", () => {
  test("a valid signature marks the booking paid and sends the owner's share, held", async () => {
    const { id, order, paymentId } = await paidBooking(30);
    const renterView = await viewAs("renter", id);
    expect(renterView).toMatchObject({ status: "paid", allowedActions: ["cancel"], payment: { status: "paid", paidPaise: TOTAL, refunds: [] } });
    expect((await viewAs("owner", id)).payment.payout).toEqual({ amountPaise: OWNER_SHARE, status: "held" });

    expect(calls.at(-1)).toEqual({
      op: "transfer",
      args: [paymentId, { account: `acc_test_${run}`, amountPaise: OWNER_SHARE, onHold: true, notes: expect.objectContaining({ booking_code: order.bookingCode }) as object }],
    });
    expect(await rowOf(`transfer:${id}`)).toMatchObject({ status: "pending", onHold: true, razorpayAccountId: `acc_test_${run}` });

    // Verifying again, or paying again, changes nothing.
    calls.length = 0;
    expect((await post("renter", `/bookings/${id}/pay/verify`, checkoutOf(order.orderId, paymentId))).status).toBe(200);
    expect(errorOf(await post("renter", `/bookings/${id}/pay`))).toBe("ALREADY_PAID");
    expect(calls).toHaveLength(0);
  });

  test("a wrong signature, another order or another user is refused", async () => {
    const id = await approvedBooking(34);
    const order = await pay(id);
    const forged = { ...checkoutOf(order.orderId), razorpaySignature: sign("guessed", "x") };
    const bad = await post("renter", `/bookings/${id}/pay/verify`, forged);
    expect([bad.status, errorOf(bad)]).toEqual([400, "INVALID_SIGNATURE"]);
    expect((await post("renter", `/bookings/${id}/pay/verify`, checkoutOf("order_other"))).status).toBe(404);
    expect((await post("stranger", `/bookings/${id}/pay/verify`, checkoutOf(order.orderId))).status).toBe(404);
    expect((await post("renter", `/bookings/${id}/pay/verify`, {})).status).toBe(400);
    expect((await viewAs("renter", id)).status).toBe("approved");
  });
});

test("an authorised but not yet captured payment shows as processing, can't be paid twice, and outlives the window", async () => {
  const id = await approvedBooking(140);
  const order = await pay(id);
  const checkout = checkoutOf(order.orderId);
  paymentStatus = "authorized";
  expect((await post("renter", `/bookings/${id}/pay/verify`, checkout)).status).toBe(200);
  expect(await viewAs("renter", id)).toMatchObject({ status: "approved", allowedActions: ["cancel"], payment: { status: "processing" } });
  expect(errorOf(await post("renter", `/bookings/${id}/pay`))).toBe("PAYMENT_PROCESSING");

  // The 30 minutes run out while Razorpay captures: the booking waits instead of expiring.
  await prisma.booking.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
  expect(await expireStaleBookings({ id })).toBe(0);
  expect((await webhook(captured(order.orderId, checkout.razorpayPaymentId))).status).toBe(200);
  expect(await viewAs("renter", id)).toMatchObject({ status: "paid", payment: { status: "paid" } });
});

test("a second payment on a paid booking is refunded from that payment", async () => {
  const { order } = await paidBooking(160);
  calls.length = 0;
  const second = next("pay");
  expect((await webhook(captured(order.orderId, second))).status).toBe(200);
  expect(await rowOf(`refund:duplicate:${second}`)).toMatchObject({ amountPaise: TOTAL, razorpayPaymentId: second });
  expect(calls).toMatchObject([{ op: "refund", args: [second, { amountPaise: TOTAL }] }]);
});

test("a payment for the wrong amount is refunded and blocks paying again", async () => {
  const id = await approvedBooking(198);
  const order = await pay(id);
  const paymentId = next("pay");
  calls.length = 0;
  expect((await webhook({ ...captured(order.orderId, paymentId, TOTAL - 100), test_run: run })).status).toBe(200);
  expect(await rowOf(`charge:${id}`)).toMatchObject({ status: "failed" });
  expect(await rowOf(`refund:mismatch:${paymentId}`)).toMatchObject({ amountPaise: TOTAL - 100, razorpayPaymentId: paymentId });
  expect(calls).toMatchObject([{ op: "refund", args: [paymentId, { amountPaise: TOTAL - 100 }] }]);
  expect((await viewAs("renter", id)).status).toBe("approved");

  const again = await post("renter", `/bookings/${id}/pay`);
  expect([again.status, errorOf(again)]).toEqual([409, "PAYMENT_UNDER_REVIEW"]);
  // Delivered again: nothing new.
  expect((await webhook({ ...captured(order.orderId, paymentId, TOTAL - 100), test_run: run })).status).toBe(200);
  expect(await prisma.payment.count({ where: { bookingId: id, kind: "refund" } })).toBe(1);
});

test("a checkout verified after the window closed says it will be refunded", async () => {
  const id = await approvedBooking(204);
  const order = await pay(id);
  await prisma.booking.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 16 * 60_000) } });
  await viewAs("renter", id);
  const res = await post("renter", `/bookings/${id}/pay/verify`, checkoutOf(order.orderId));
  expect([res.status, errorOf(res)]).toEqual([409, "PAYMENT_WINDOW_CLOSED"]);
  expect(await rowOf(`refund:late:${id}`)).toMatchObject({ amountPaise: TOTAL });
});

test("a capture nobody reported is found at Razorpay: too late, so it is refunded in full", async () => {
  const id = await approvedBooking(230);
  const order = await pay(id);
  // The renter closed the page after paying and the webhook never came; the window and its grace ran out.
  await prisma.booking.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 20 * 60_000) } });
  expect(await expireStaleBookings({ id })).toBe(1);
  const paymentId = next("pay");
  paymentsByOrder.set(order.orderId, [{ id: paymentId, status: "captured", amount: TOTAL }]);
  calls.length = 0;
  expect(await reconcileCharges()).toBe(1);
  expect(await rowOf(`refund:late:${id}`)).toMatchObject({ amountPaise: TOTAL });
  await settleBackground();
  expect(calls).toMatchObject([{ op: "refund", args: [paymentId, { amountPaise: TOTAL }] }]);
  // Expired, and the money goes back: never shown as paid.
  expect(await viewAs("renter", id)).toMatchObject({ status: "expired", payment: { status: "refunding", paidPaise: TOTAL } });
  // Already confirmed: later sweeps leave it alone.
  expect(await reconcileCharges()).toBe(0);
  // The refund gave up after every retry: the renter is told support has to send it.
  await prisma.payment.update({ where: { idempotencyKey: `refund:late:${id}` }, data: { status: "failed" } });
  expect((await viewAs("renter", id)).payment.status).toBe("refund_failed");
});

test("a capture is still found after the server slept for hours", async () => {
  const id = await approvedBooking(260);
  const order = await pay(id);
  await prisma.booking.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 20 * 60_000) } });
  expect(await expireStaleBookings({ id })).toBe(1);
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  // Expired two hours ago; the charge was checked 10 minutes ago: not due again yet.
  await prisma.booking.update({ where: { id }, data: { updatedAt: hoursAgo(2) } });
  await prisma.payment.update({ where: { razorpayOrderId: order.orderId }, data: { updatedAt: new Date(Date.now() - 10 * 60_000) } });
  paymentsByOrder.set(order.orderId, [{ id: next("pay"), status: "captured", amount: TOTAL }]);
  expect(await reconcileCharges()).toBe(0);
  // An hour since the last check: checked again, and the late payment is refunded.
  await prisma.payment.update({ where: { razorpayOrderId: order.orderId }, data: { updatedAt: hoursAgo(1.5) } });
  expect(await reconcileCharges()).toBe(1);
  expect(await rowOf(`refund:late:${id}`)).toMatchObject({ amountPaise: TOTAL });
});

test("a payment that failed at capture reopens paying without its webhook", async () => {
  const id = await approvedBooking(270);
  const order = await pay(id);
  const checkout = checkoutOf(order.orderId);
  paymentStatus = "authorized";
  expect((await post("renter", `/bookings/${id}/pay/verify`, checkout)).status).toBe(200);
  expect((await viewAs("renter", id)).payment.status).toBe("processing");
  // Near the end of the window, Razorpay says the payment failed; the payment.failed webhook never came.
  await prisma.booking.update({ where: { id }, data: { expiresAt: new Date(Date.now() + 60_000) } });
  paymentsByOrder.set(order.orderId, [{ id: checkout.razorpayPaymentId, status: "failed", amount: TOTAL }]);
  expect(await reconcileCharges()).toBe(0);
  expect(await rowOf(`charge:${id}`)).toMatchObject({ status: "created", razorpayPaymentId: null, failureReason: "payment failed" });
  expect((await viewAs("renter", id)).payment.status).toBe("unpaid");
  expect((await post("renter", `/bookings/${id}/pay`)).status).toBe(200);
});

test("failed refunds wait longer between tries, over days", async () => {
  const { id } = await paidBooking(250);
  failNext = "refund";
  expect((await post("renter", `/bookings/${id}/cancel`)).status).toBe(200);
  await settleBackground();
  const key = `refund:cancel:${id}`;
  expect(await rowOf(key)).toMatchObject({ status: "created", attempts: 1 });
  const age = (ms: number) => prisma.payment.update({ where: { idempotencyKey: key }, data: { updatedAt: new Date(Date.now() - ms) } });
  calls.length = 0;
  await age((RETRY_AFTER_MS[1] ?? 0) - 60_000);
  await retryPendingPayments();
  expect(opsOf()).toEqual([]);
  await age((RETRY_AFTER_MS[1] ?? 0) + 60_000);
  await retryPendingPayments();
  expect(opsOf()).toEqual(["refund"]);
  expect(MAX_ATTEMPTS).toBe(RETRY_AFTER_MS.length);
  expect(RETRY_AFTER_MS.reduce((sum, wait) => sum + wait, 0)).toBeGreaterThan(3 * 24 * 3_600_000);
});

test("a refund Razorpay turns down keeps Razorpay's reason and is retried", async () => {
  const { id } = await paidBooking(190);
  loseNext = "refund";
  expect((await post("renter", `/bookings/${id}/cancel`)).status).toBe(200);
  expect(await rowOf(`refund:cancel:${id}`)).toMatchObject({
    status: "created",
    attempts: 1,
    failureReason: "Razorpay answered 400 BAD_REQUEST_ERROR: invalid request sent",
  });
  expect((await viewAs("renter", id)).payment).toMatchObject({ refunds: [{ status: "retrying" }] });
});

test("a transfer whose answer was lost is found, not sent twice", async () => {
  const id = await approvedBooking(170);
  const order = await pay(id);
  loseNext = "transfer";
  await post("renter", `/bookings/${id}/pay/verify`, checkoutOf(order.orderId));
  expect(await rowOf(`transfer:${id}`)).toMatchObject({ status: "created", razorpayTransferId: null });
  calls.length = 0;
  await executePending(id);
  expect(opsOf()).toEqual([]);
  expect((await rowOf(`transfer:${id}`)).razorpayTransferId).toBe(transfersByRow.get((await rowOf(`transfer:${id}`)).id));
});

describe("webhooks", () => {
  test("stored events keep ids and amounts, not the payer's card or contact details", async () => {
    const id = await approvedBooking(150);
    const order = await pay(id);
    const event = captured(order.orderId, next("pay"));
    const eventId = randomUUID();
    const entity = { ...event.payload.payment.entity, email: "payer@example.com", contact: "+919999999999", vpa: "payer@upi", card: { last4: "1111" } };
    expect((await webhook({ ...event, test_run: run, payload: { payment: { entity } } }, { eventId })).status).toBe(200);
    const stored = JSON.stringify((await prisma.webhookEvent.findUniqueOrThrow({ where: { id: eventId } })).payload);
    expect(stored).toContain(order.orderId);
    expect(stored).not.toMatch(/payer@|9999999999|1111/);
  });

  test("signature checked on the raw body; unsigned or tampered events are refused", async () => {
    const event = { event: "payment.captured", test_run: run, payload: {} };
    expect(errorOf(await webhook(event, { secret: "wrong" }))).toBe("INVALID_SIGNATURE");
    const unsigned = await request(app).post(api("/payments/razorpay/webhook")).set("Content-Type", "application/json").send(JSON.stringify(event));
    expect(unsigned.status).toBe(400);
    const notJson = "not json";
    const garbage = await request(app).post(api("/payments/razorpay/webhook")).set("Content-Type", "application/json").set("X-Razorpay-Signature", sign(WEBHOOK_SECRET, notJson)).send(notJson);
    expect([garbage.status, errorOf(garbage)]).toEqual([400, "VALIDATION_FAILED"]);
    const notEvent = JSON.stringify({ hello: run });
    const wrongShape = await request(app).post(api("/payments/razorpay/webhook")).set("Content-Type", "application/json").set("X-Razorpay-Signature", sign(WEBHOOK_SECRET, notEvent)).send(notEvent);
    expect(wrongShape.status).toBe(400);
  });

  test("payment.captured marks the booking paid once, however often it is delivered", async () => {
    const id = await approvedBooking(38);
    const order = await pay(id);
    const paymentId = next("pay");
    const eventId = `evt_${run}_captured`;
    const body = { ...captured(order.orderId, paymentId), test_run: run };

    const first = await webhook(body, { eventId });
    expect(first.body).toEqual({ received: true, duplicate: false });
    expect((await viewAs("renter", id)).status).toBe("paid");
    expect(opsOf()).toEqual(["createOrder", "transfer"]);

    // The same event again, and order.paid for the same payment: nothing more happens.
    expect((await webhook(body, { eventId })).body).toEqual({ received: true, duplicate: true });
    const orderPaid = { event: "order.paid", test_run: run, payload: { order: { entity: { id: order.orderId } }, payment: { entity: { id: paymentId } } } };
    expect((await webhook(orderPaid)).body).toEqual({ received: true, duplicate: false });
    // Without an event id, an identical body is recognised by its hash.
    expect((await webhook(orderPaid, { eventId: null })).body).toEqual({ received: true, duplicate: false });
    expect((await webhook(orderPaid, { eventId: null })).body).toEqual({ received: true, duplicate: true });
    expect(opsOf()).toEqual(["createOrder", "transfer"]);
    const timeline = await prisma.bookingEvent.findMany({ where: { bookingId: id, toStatus: "paid" } });
    expect(timeline).toHaveLength(1);
  });

  test("a payment after the window closed is refunded in full; the booking stays expired", async () => {
    const id = await approvedBooking(42);
    const order = await pay(id);
    await prisma.booking.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 16 * 60_000) } });
    await viewAs("renter", id); // the sweep expires it, past the grace period
    const paymentId = next("pay");
    await webhook({ ...captured(order.orderId, paymentId), test_run: run });

    const view = await viewAs("renter", id);
    expect(view.status).toBe("expired");
    expect(view.payment.refunds).toEqual([{ kind: "booking", amountPaise: TOTAL, status: "processing", note: "paid after the booking was expired" }]);
    expect(calls.at(-1)).toMatchObject({ op: "refund", args: [paymentId, { amountPaise: TOTAL }] });

    // Razorpay reports the refund done.
    const refund = await rowOf(`refund:late:${id}`);
    await webhook({ event: "refund.processed", test_run: run, payload: { refund: { entity: { id: refund.razorpayRefundId, payment_id: paymentId, notes: { gearloop_payment_id: refund.id } } } } });
    expect((await viewAs("renter", id)).payment.refunds[0]?.status).toBe("refunded");
  });

  test("a captured amount that doesn't match is not marked paid", async () => {
    const id = await approvedBooking(46);
    const order = await pay(id);
    await webhook({ ...captured(order.orderId, next("pay"), TOTAL - 1), test_run: run });
    expect((await viewAs("renter", id)).status).toBe("approved");
    expect((await prisma.payment.findFirstOrThrow({ where: { bookingId: id, kind: "charge" } })).failureReason).toMatch(/expected/);
  });

  test("payment.failed is noted, refund.failed marks the refund, unknown events are ignored", async () => {
    const id = await approvedBooking(50);
    const order = await pay(id);
    await webhook({ event: "payment.failed", test_run: run, payload: { payment: { entity: { id: next("pay"), order_id: order.orderId, error_description: "Card declined" } } } });
    expect((await prisma.payment.findFirstOrThrow({ where: { bookingId: id, kind: "charge" } })).failureReason).toBe("Card declined");

    // The renter can still pay on the same order afterwards.
    const checkout = checkoutOf(order.orderId);
    expect((await post("renter", `/bookings/${id}/pay/verify`, checkout)).status).toBe(200);
    await post("renter", `/bookings/${id}/cancel`);
    const refund = await rowOf(`refund:cancel:${id}`);
    await webhook({ event: "refund.failed", test_run: run, payload: { refund: { entity: { id: refund.razorpayRefundId } } } });
    // Back in the queue for the sweeper, as a fresh refund.
    expect(await rowOf(`refund:cancel:${id}`)).toMatchObject({ status: "created", attempts: 1, razorpayRefundId: null, refundRound: 1 });
    expect((await viewAs("renter", id)).payment.refunds).toMatchObject([{ status: "retrying" }]);
    // A new round is a new refund: Razorpay would replay a reused key and reject a reused receipt.
    calls.length = 0;
    await executePending(id);
    expect(calls).toMatchObject([{ op: "refund", args: [checkout.razorpayPaymentId, { receipt: `${refund.id}-r1`, idempotencyKey: `${refund.id}-r1` }] }]);
    // The last allowed failure: support has to step in.
    const last = next("rfnd");
    await prisma.payment.update({ where: { id: refund.id }, data: { attempts: MAX_ATTEMPTS - 1, razorpayRefundId: last } });
    await webhook({ event: "refund.failed", test_run: run, payload: { refund: { entity: { id: last } } } });
    expect(await rowOf(`refund:cancel:${id}`)).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });

    for (const event of ["payment.authorized", "transfer.processed", "payment.captured", "refund.processed", "payment.failed"]) {
      expect((await webhook({ event, test_run: run, payload: {} })).status).toBe(200);
    }
    expect(await confirmPayment({ orderId: "order_unknown", paymentId: "pay_x" })).toBe("unknown_order");
  });
});

describe("cancelling a paid booking", () => {
  test("renter, more than 48h before pickup: rent, deposit back; owner's transfer reversed", async () => {
    const { id, paymentId } = await paidBooking(60);
    calls.length = 0;
    const res = await post("renter", `/bookings/${id}/cancel`, { reason: "Trip cancelled" });
    expect(z.object({ status: z.string() }).parse(res.body).status).toBe("cancelled");

    const refund = await rowOf(`refund:cancel:${id}`);
    expect(refund).toMatchObject({ kind: "refund", amountPaise: 740_000, status: "pending" });
    const transfer = await rowOf(`transfer:${id}`);
    expect(transfer).toMatchObject({ status: "reversed", reversedPaise: OWNER_SHARE, onHold: false });
    // The owner's money is taken back first, then the renter refunded from the original payment.
    expect(opsOf()).toEqual(["reverseTransfer", "refund"]);
    expect(calls.find((call) => call.op === "refund")?.args[0]).toBe(paymentId);
    expect((await viewAs("owner", id)).payment.payout).toEqual({ amountPaise: 0, status: "reversed" });
  });

  test("renter, 24–48h before: half the rent back; the owner keeps half less commission", async () => {
    const { id } = await paidBooking(70);
    // Move the pickup to 36 hours from now (keeping the 3-day length).
    const start = new Date(Date.now() + 36 * 3_600_000);
    const startDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(start);
    const hours = (Date.parse(`${startDay}T00:00:00+05:30`) - Date.now()) / 3_600_000;
    await prisma.booking.update({ where: { id }, data: { startDate: new Date(`${startDay}T00:00:00Z`), endDate: new Date(`${addDays(startDay, 3)}T00:00:00Z`) } });
    calls.length = 0;
    await post("renter", `/bookings/${id}/cancel`);

    const half = hours > 48 ? 1 : hours >= 24 ? 0.5 : 0; // the day boundary decides
    const rentBack = 240_000 * half;
    expect((await rowOf(`refund:cancel:${id}`)).amountPaise).toBe(rentBack + 500_000);
    const kept = 240_000 - rentBack;
    const transfer = await rowOf(`transfer:${id}`);
    expect(transfer.reversedPaise).toBe(OWNER_SHARE - (kept - Math.round(kept * 0.05)));
    expect(transfer.status).toBe(kept > 0 ? "succeeded" : "reversed");
    expect(opsOf()).toEqual(kept > 0 ? ["reverseTransfer", "releaseTransfer", "refund"] : ["reverseTransfer", "refund"]);
  });

  test("owner cancels: full refund to the renter, nothing to the owner, and a strike", async () => {
    const { id } = await paidBooking(80);
    const strikes = (await prisma.user.findUniqueOrThrow({ where: { id: users.owner.id } })).strikes;
    expect((await viewAs("owner", id)).allowedActions).toEqual(["cancel"]);
    await post("owner", `/bookings/${id}/cancel`, { reason: "Camera broke" });
    expect((await rowOf(`refund:cancel:${id}`)).amountPaise).toBe(TOTAL);
    expect((await rowOf(`transfer:${id}`)).status).toBe("reversed");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: users.owner.id } })).strikes).toBe(strikes + 1);
    expect((await viewAs("renter", id)).payment.refunds).toEqual([{ kind: "booking", amountPaise: TOTAL, status: "processing", note: "owner cancelled: full refund" }]);
  });

  test("the third strike pauses the owner's live listings; the renter is told about the refund", async () => {
    const { id } = await paidBooking(84);
    const before = await prisma.user.findUniqueOrThrow({ where: { id: users.owner.id }, select: { strikes: true } });
    await prisma.user.update({ where: { id: users.owner.id }, data: { strikes: 2 } });
    try {
      await settleBackground();
      testOutbox.length = 0;
      expect((await post("owner", `/bookings/${id}/cancel`)).status).toBe(200);
      expect((await prisma.item.findUniqueOrThrow({ where: { id: itemId } })).status).toBe("paused");
      await settleBackground();
      expect(testOutbox.at(-1)?.text).toMatch(/being refunded/);
      expect(testOutbox.at(-1)?.text).not.toMatch(/haven't been charged/);
    } finally {
      await prisma.user.update({ where: { id: users.owner.id }, data: before });
      await prisma.item.update({ where: { id: itemId }, data: { status: "live" } });
    }
  });

  test("if the transfer never went out, the cancellation just sends nothing", async () => {
    const id = await approvedBooking(90);
    const order = await pay(id);
    failNext = "transfer";
    await post("renter", `/bookings/${id}/pay/verify`, checkoutOf(order.orderId));
    expect(await rowOf(`transfer:${id}`)).toMatchObject({ status: "created", razorpayTransferId: null, failureReason: "fake transfer failed" });
    calls.length = 0;
    await post("owner", `/bookings/${id}/cancel`);
    expect(await rowOf(`transfer:${id}`)).toMatchObject({ status: "reversed" });
    expect(opsOf()).toEqual(["refund"]);
  });
});

describe("return, deposit and retries", () => {
  test("release on return, deposit refund on completion; each runs once", async () => {
    const { id } = await paidBooking(100);
    await prisma.booking.update({ where: { id }, data: { status: "returned", lateFeePaise: 75_000 } });
    calls.length = 0;

    await releaseOwnerPayout(id);
    await releaseOwnerPayout(id);
    expect(opsOf()).toEqual(["releaseTransfer"]);
    expect((await viewAs("owner", id)).payment.payout).toEqual({ amountPaise: OWNER_SHARE, status: "released" });

    // Completed with a late fee: the owner keeps it from the deposit.
    calls.length = 0;
    expect(await settleDeposit(id)).toEqual({ refundPaise: 425_000, claimPaise: 75_000 });
    expect(await settleDeposit(id, { ownerKeepsPaise: 0 })).toEqual({ refundPaise: 425_000, claimPaise: 75_000 });
    expect(opsOf()).toEqual(["refund", "transfer"]);
    expect(calls[1]?.args[1]).toMatchObject({ amountPaise: 75_000, onHold: false });
    expect((await viewAs("renter", id)).payment.refunds).toContainEqual({ kind: "deposit", amountPaise: 425_000, status: "processing", note: null });
  });

  test("after a dispute the admin's split decides the partial refund", async () => {
    const { id } = await paidBooking(110);
    await expect(settleDeposit(id)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    await expect(settleDeposit("nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await prisma.booking.update({ where: { id }, data: { status: "disputed" } });
    expect(await settleDeposit(id, { ownerKeepsPaise: 200_000, note: "scratched lens" })).toEqual({ refundPaise: 300_000, claimPaise: 200_000 });
    expect(await rowOf(`deposit_claim:${id}`)).toMatchObject({ status: "succeeded", note: "scratched lens" });
  });

  test("a failed Razorpay call is recorded and retried by the sweeper", async () => {
    const { id } = await paidBooking(120);
    await prisma.booking.update({ where: { id }, data: { status: "completed" } });
    failNext = "refund";
    await settleDeposit(id);
    expect(await rowOf(`deposit_refund:${id}`)).toMatchObject({ status: "created", failureReason: "fake refund failed" });

    calls.length = 0;
    expect(await retryPendingPayments(-60_000)).toBeGreaterThanOrEqual(1);
    expect(await rowOf(`deposit_refund:${id}`)).toMatchObject({ status: "pending", failureReason: null });
    expect(opsOf()).toContain("refund");
    await executePending(id);
  });

  test("Route needs the owner's linked account (mock Route doesn't)", async () => {
    await prisma.user.update({ where: { id: users.owner.id }, data: { razorpayAccountId: null } });
    try {
      const { id } = await paidBooking(130);
      // Waiting, not failing: no tries are used up and the sweeper leaves it alone.
      expect(await rowOf(`transfer:${id}`)).toMatchObject({ status: "created", attempts: 0, failureReason: "the owner has no Razorpay linked account yet" });
      await prisma.payment.update({ where: { idempotencyKey: `transfer:${id}` }, data: { updatedAt: new Date(Date.now() - 120_000) } });
      calls.length = 0;
      await retryPendingPayments();
      expect(calls.filter((call) => call.op === "transfer")).toEqual([]);

      useRazorpayForTests({ keyId: "rzp_test_fake", keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET, route: "mock", gateway });
      await executePending(id);
      expect(await rowOf(`transfer:${id}`)).toMatchObject({ status: "pending", razorpayAccountId: "acc_mock_demo" });
    } finally {
      await prisma.user.update({ where: { id: users.owner.id }, data: { razorpayAccountId: `acc_test_${run}` } });
    }
  });
});
