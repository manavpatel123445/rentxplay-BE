/** After payment: photos, pickup, return and late fee, completion, disputes, reviews, reminders and the tracker. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "@jest/globals";
import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../../app.ts";
import { settleBackground } from "../../lib/background.ts";
import { prisma } from "../../lib/db.ts";
import { addDays, todayInKolkata, toDbDate } from "../../lib/dates.ts";
import { testOutbox } from "../../lib/mailer.ts";
import { resetRateLimits } from "../../middlewares/rate-limit.ts";
import { issueRefreshToken, signAccessToken } from "../auth/tokens.ts";
import { type PaymentGateway, useRazorpayForTests } from "../payments/razorpay.ts";
import { configureUploadsForTests } from "../uploads/uploads.service.ts";
import { completeUndisputedReturns, runTrackingSweep, sendDueReminders } from "./tracking.service.ts";
import { returnDueAt } from "./tracking-rules.ts";

const app = createApp();
const run = randomUUID().slice(0, 8);
const day = (n: number) => addDays(todayInKolkata(), n);
const api = (path: string) => `/api/v1${path}`;
const HOUR = 3_600_000;

const KEY_SECRET = "test_key_secret_for_tracking";
const sign = (data: string) => createHmac("sha256", KEY_SECRET).update(data).digest("hex");

// ── Fake Razorpay ─────────────────────────────────────────────────────────

const calls: { op: string; args: unknown[] }[] = [];
let seq = 0;
const next = (prefix: string) => `${prefix}_${run}${String((seq += 1)).padStart(4, "0")}`;
const gateway: PaymentGateway = {
  fetchPayment: () => Promise.resolve({ status: "captured" }),
  createOrder: (input) => Promise.resolve({ id: next("order"), amount: input.amountPaise }),
  refund: (paymentId, input) => {
    calls.push({ op: "refund", args: [paymentId, input.amountPaise] });
    return Promise.resolve({ id: next("rfnd"), status: "pending" });
  },
  transfer: (paymentId, input) => {
    calls.push({ op: "transfer", args: [paymentId, input.amountPaise, input.onHold] });
    return Promise.resolve({ id: next("trf") });
  },
  findTransfer: () => Promise.resolve(null),
  orderPayments: () => Promise.resolve([]),
  releaseTransfer: (transferId) => {
    calls.push({ op: "releaseTransfer", args: [transferId] });
    return Promise.resolve();
  },
  reverseTransfer: (transferId, amountPaise) => {
    calls.push({ op: "reverseTransfer", args: [transferId, amountPaise] });
    return Promise.resolve({ id: next("rvrsl") });
  },
};

// ── Fixtures ──────────────────────────────────────────────────────────────

type Who = "owner" | "renter" | "stranger" | "admin";
const users: Record<Who, { id: string; token: string }> = {
  owner: { id: "", token: "" },
  renter: { id: "", token: "" },
  stranger: { id: "", token: "" },
  admin: { id: "", token: "" },
};
let groupId = "";
let categoryId = "";
const itemIds: string[] = [];

const as = (who: Who) => ({ Authorization: `Bearer ${users[who].token}` });
const post = (who: Who, path: string, body: object = {}) => request(app).post(api(path)).set(as(who)).send(body);
const errorOf = (res: request.Response) => z.object({ error: z.object({ code: z.string() }) }).parse(res.body).error.code;

const step = z.object({ key: z.string(), state: z.enum(["done", "current", "upcoming", "skipped"]), at: z.string().nullable(), by: z.string().nullable() });
const nextBody = z.object({ who: z.string(), action: z.string().nullable(), label: z.string(), dueAt: z.string().nullable() }).nullable();
const review = z.object({ rating: z.number(), text: z.string().nullable(), createdAt: z.string() }).nullable();
const bookingBody = z.object({
  id: z.uuid(),
  code: z.string(),
  status: z.string(),
  allowedActions: z.array(z.string()),
  pickedUpAt: z.string().nullable(),
  returnedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  returnDueAt: z.string(),
  price: z.object({ ratePaise: z.number(), depositPaise: z.number(), lateFeePaise: z.number() }),
  tracker: z.object({ current: z.string().nullable(), steps: z.array(step), next: nextBody, ended: z.object({ status: z.string(), at: z.string().nullable() }).nullable() }),
  photos: z.array(z.object({ id: z.uuid(), stage: z.enum(["pickup", "return"]), url: z.string(), takenAt: z.string(), by: z.enum(["renter", "owner"]) })),
  reviews: z.object({ mine: review, theirs: review, theirsWritten: z.boolean() }),
  dispute: z
    .object({ status: z.string(), openedBy: z.string(), reason: z.string(), claimPaise: z.number(), ownerKeepsPaise: z.number().nullable(), resolvedAt: z.string().nullable() })
    .nullable(),
  timeline: z.array(z.object({ from: z.string().nullable(), to: z.string(), by: z.string(), note: z.string().nullable() })),
});
type Booking = z.infer<typeof bookingBody>;
const parsed = (res: request.Response) => bookingBody.parse(res.body);
const viewAs = async (who: Who, id: string) => parsed(await request(app).get(api(`/bookings/${id}`)).set(as(who)));
const statesOf = (booking: Booking) => booking.tracker.steps.map((one) => `${one.key}:${one.state}`);

// Each test books its own item, so dates never clash. 3 days × ₹800 = ₹2,400; deposit ₹5,000.
const RATE = 80_000;
const DEPOSIT = 500_000;

async function newItem() {
  const item = await prisma.item.create({
    data: {
      ownerId: users.owner.id,
      categoryId,
      slug: `test-track-item-${run}-${itemIds.length}`,
      title: `Test Tracking Camera ${run}`,
      description: "A camera for tracking tests.",
      condition: "good",
      price1dPaise: 100_000,
      price3dPaise: RATE,
      price7dPaise: 60_000,
      depositPaise: DEPOSIT,
      minDays: 1,
      maxDays: 14,
      area: "Satellite",
      lat: 23.0258,
      lng: 72.5244,
      status: "live",
    },
  });
  itemIds.push(item.id);
  return item.id;
}

/** Requested, approved and paid through Checkout: a booking from `startIn` days for 3 days. */
async function paidBooking(startIn = 0) {
  const itemId = await newItem();
  const created = await post("renter", "/bookings", { itemId, from: day(startIn), to: day(startIn + 3), handover: "pickup" });
  expect(created.status).toBe(201);
  const { id } = z.object({ id: z.uuid() }).parse(created.body);
  expect((await post("owner", `/bookings/${id}/approve`)).status).toBe(200);
  const order = z.object({ orderId: z.string() }).parse((await post("renter", `/bookings/${id}/pay`)).body);
  const paymentId = next("pay");
  const verified = await post("renter", `/bookings/${id}/pay/verify`, {
    razorpayOrderId: order.orderId,
    razorpayPaymentId: paymentId,
    razorpaySignature: sign(`${order.orderId}|${paymentId}`),
  });
  expect(verified.status).toBe(200);
  return id;
}

/** Uploads (signed URLs from the API) then records `count` photos for a stage. */
async function addPhotos(who: Who, id: string, stage: "pickup" | "return", count = 1) {
  const uploads = await post(who, `/bookings/${id}/photos/uploads`, { stage, count, contentTypes: Array(count).fill("image/jpeg"), contentLengths: Array(count).fill(1000) });
  expect(uploads.status).toBe(201);
  const keys = z.object({ data: z.array(z.object({ s3Key: z.string() })) }).parse(uploads.body).data.map((upload) => upload.s3Key);
  return post(who, `/bookings/${id}/photos`, { stage, keys });
}

async function pickedUp() {
  const id = await paidBooking(0);
  expect((await addPhotos("renter", id, "pickup")).status).toBe(201);
  expect((await post("renter", `/bookings/${id}/pickup`)).status).toBe(200);
  return id;
}

async function returned() {
  const id = await pickedUp();
  expect((await post("owner", `/bookings/${id}/return`)).status).toBe(200);
  return id;
}

const ours = () => ({ itemId: { in: itemIds } });
const mailFor = (code: string) => testOutbox.filter((mail) => mail.text.includes(code));

beforeAll(async () => {
  const group = await prisma.categoryGroup.create({ data: { slug: `test-track-group-${run}`, name: "Tracking Test Group", position: 95 } });
  groupId = group.id;
  categoryId = (await prisma.category.create({ data: { groupId, slug: `test-track-cat-${run}`, name: "Tracking Test", specSchema: [] } })).id;
  for (const [index, who] of (Object.keys(users) as Who[]).entries()) {
    const user = await prisma.user.create({
      data: {
        email: `test-track-${who}-${run}@rentxplay.test`,
        name: `Track ${who}`,
        phone: `+9196${run.replace(/\D/g, "").padEnd(4, "0").slice(0, 4)}${String(index).padStart(4, "0")}`,
        emailVerifiedAt: new Date(),
        ...(who === "admin" && { role: "admin" as const }),
        ...(who === "owner" && { razorpayAccountId: `acc_track_${run}` }),
      },
    });
    users[who] = { id: user.id, token: await signAccessToken(user.id, user.role, (await issueRefreshToken(user.id)).sessionId) };
  }
});

beforeEach(() => {
  resetRateLimits();
  calls.length = 0;
  configureUploadsForTests({ allowLocalStub: true });
  useRazorpayForTests({ keyId: "rzp_test_fake", keySecret: KEY_SECRET, webhookSecret: "unused", route: "live", gateway });
});

afterAll(async () => {
  useRazorpayForTests(null);
  configureUploadsForTests(undefined);
  await settleBackground();
  const ids = Object.values(users).map((user) => user.id);
  const bookings = { OR: [{ renterId: { in: ids } }, { ownerId: { in: ids } }] };
  await prisma.review.deleteMany({ where: { booking: bookings } });
  await prisma.dispute.deleteMany({ where: { booking: bookings } });
  await prisma.payment.deleteMany({ where: { booking: bookings } });
  await prisma.booking.deleteMany({ where: bookings });
  await prisma.item.deleteMany({ where: { categoryId } });
  await prisma.category.deleteMany({ where: { id: categoryId } });
  await prisma.categoryGroup.deleteMany({ where: { id: groupId } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

// ── Tests ─────────────────────────────────────────────────────────────────

describe("pickup", () => {
  test("before the pickup day: only cancel, and the tracker counts down to the pickup", async () => {
    const id = await paidBooking(5);
    const booking = await viewAs("renter", id);
    expect(booking.allowedActions).toEqual(["cancel"]);
    expect(statesOf(booking)).toEqual(["requested:done", "approved:done", "paid:done", "picked_up:current", "returned:upcoming", "completed:upcoming", "reviewed:upcoming"]);
    expect(booking.tracker.steps.map((one) => one.by)).toEqual(["renter", "owner", "renter", null, null, null, null]);
    expect(booking.tracker.next).toMatchObject({ who: "both", action: null, dueAt: new Date(`${day(5)}T00:00:00+05:30`).toISOString() });
    expect(booking.returnDueAt).toBe(returnDueAt(day(8)).toISOString());

    expect(errorOf(await post("renter", `/bookings/${id}/pickup`))).toBe("PICKUP_NOT_OPEN");
    const early = await post("renter", `/bookings/${id}/photos/uploads`, { stage: "pickup", count: 1, contentTypes: ["image/jpeg"], contentLengths: [1000] });
    expect(errorOf(early)).toBe("PHOTOS_CLOSED");
  });

  test("on the pickup day: a photo first, then either side confirms; strangers get 404", async () => {
    const id = await paidBooking(0);
    const before = await viewAs("owner", id);
    expect(before.allowedActions).toEqual(["pickup", "add_photo", "cancel"]);
    expect(before.tracker.next).toMatchObject({ who: "both", action: "add_photo" });
    expect(errorOf(await post("renter", `/bookings/${id}/pickup`))).toBe("PICKUP_PHOTO_REQUIRED");
    expect((await post("stranger", `/bookings/${id}/pickup`)).status).toBe(404);
    expect((await post("stranger", `/bookings/${id}/photos`, { stage: "pickup", keys: ["x"] })).status).toBe(400);

    // A key from someone else's upload (here, the owner's prefix) can't be attached.
    const ownerKey = `handover/${id}/${users.owner.id}/${randomUUID()}.jpg`;
    expect(errorOf(await post("renter", `/bookings/${id}/photos`, { stage: "pickup", keys: [ownerKey] }))).toBe("VALIDATION_FAILED");
    // Return photos aren't open yet.
    expect(errorOf(await post("renter", `/bookings/${id}/photos`, { stage: "return", keys: [`handover/${id}/${users.renter.id}/${randomUUID()}.jpg`] }))).toBe("PHOTOS_CLOSED");

    const withPhoto = parsed(await addPhotos("renter", id, "pickup", 2));
    expect(withPhoto.photos).toHaveLength(2);
    expect(withPhoto.photos[0]).toMatchObject({ stage: "pickup", by: "renter" });
    expect(withPhoto.tracker.next).toMatchObject({ action: "pickup" });

    const res = await post("owner", `/bookings/${id}/pickup`);
    expect(res.status).toBe(200);
    const after = parsed(res);
    expect(after).toMatchObject({ status: "picked_up", allowedActions: ["return", "add_photo"] });
    expect(after.pickedUpAt).not.toBeNull();
    expect(after.timeline.at(-1)).toMatchObject({ from: "paid", to: "picked_up", by: "owner" });
    expect(after.tracker.current).toBe("returned");
    expect(after.tracker.steps[3]).toMatchObject({ state: "done", by: "owner" });
    expect(after.tracker.next).toMatchObject({ who: "owner", action: "return" });

    const renter = await viewAs("renter", id);
    expect(renter.allowedActions).toEqual(["add_photo"]);
    expect(renter.tracker.next).toMatchObject({ who: "renter", action: "add_photo", label: expect.stringMatching(/^Return it by 8 pm on /) as unknown });
    expect(errorOf(await post("renter", `/bookings/${id}/pickup`))).toBe("INVALID_TRANSITION");
    // The other side can still add pickup photos after the pickup.
    expect((await addPhotos("owner", id, "pickup")).status).toBe(201);
  });
});

describe("return and completion", () => {
  test("only the owner confirms the return; on time there's no late fee and the payout is released", async () => {
    const id = await pickedUp();
    expect((await post("renter", `/bookings/${id}/return`)).status).toBe(403);
    calls.length = 0;
    const res = await post("owner", `/bookings/${id}/return`);
    expect(res.status).toBe(200);
    const booking = parsed(res);
    expect(booking).toMatchObject({ status: "returned", allowedActions: ["complete", "dispute", "add_photo"], price: { lateFeePaise: 0 } });
    expect(booking.tracker.next).toMatchObject({ who: "owner", action: "complete" });
    expect(calls.map((call) => call.op)).toContain("releaseTransfer");
    const transfer = await prisma.payment.findUniqueOrThrow({ where: { idempotencyKey: `transfer:${id}` } });
    expect(transfer).toMatchObject({ onHold: false, status: "succeeded" });
    await settleBackground();
    expect(mailFor(booking.code).some((mail) => mail.subject.startsWith("The owner confirmed the return"))).toBe(true);
  });

  test("late: 1.5 × the day rate per extra day, timed from the renter's return photo; it comes out of the deposit", async () => {
    const id = await pickedUp();
    // The rental ended two days ago; the renter photographed the hand-back 1 hour after the due time.
    const endDay = day(-2);
    await prisma.booking.update({ where: { id }, data: { startDate: toDbDate(day(-5)), endDate: toDbDate(endDay), pickedUpAt: new Date(Date.now() - 5 * 24 * HOUR) } });
    expect((await addPhotos("renter", id, "return")).status).toBe(201);
    await prisma.handoverPhoto.updateMany({ where: { bookingId: id, stage: "return" }, data: { takenAt: new Date(returnDueAt(endDay).getTime() + HOUR) } });

    const booking = parsed(await post("owner", `/bookings/${id}/return`));
    expect(booking.price.lateFeePaise).toBe(120_000);
    expect(booking.timeline.at(-1)).toMatchObject({ to: "returned", note: "1 day late: ₹1,200 late fee" });

    calls.length = 0;
    const done = parsed(await post("owner", `/bookings/${id}/complete`));
    expect(done).toMatchObject({ status: "completed", allowedActions: ["review"] });
    expect(done.tracker.current).toBe("reviewed");
    const deposit = await prisma.payment.findMany({ where: { bookingId: id, kind: { in: ["deposit_refund", "deposit_claim"] } }, orderBy: { kind: "asc" } });
    expect(deposit.map((row) => [row.kind, row.amountPaise])).toEqual([
      ["deposit_refund", DEPOSIT - 120_000],
      ["deposit_claim", 120_000],
    ]);
    expect(calls.map((call) => call.op).sort()).toEqual(["refund", "transfer"]);
    await settleBackground();
    expect(mailFor(done.code).some((mail) => mail.subject === `Booking ${done.code} is complete` && mail.text.includes("₹3,800"))).toBe(true);
  });

  test("a renter's return photo from before the return day doesn't count, so keeping the item still costs a late fee", async () => {
    const id = await pickedUp();
    const endDay = day(-2);
    await prisma.booking.update({ where: { id }, data: { startDate: toDbDate(day(-5)), endDate: toDbDate(endDay), pickedUpAt: new Date(Date.now() - 5 * 24 * HOUR) } });
    expect((await addPhotos("renter", id, "return")).status).toBe(201);
    // Photographed right after pickup, days before the return day.
    await prisma.handoverPhoto.updateMany({ where: { bookingId: id, stage: "return" }, data: { takenAt: new Date(Date.now() - 5 * 24 * HOUR + HOUR) } });

    const booking = parsed(await post("owner", `/bookings/${id}/return`));
    // Timed from the owner's confirmation now, about two days after the due time.
    expect(booking.price.lateFeePaise).toBeGreaterThanOrEqual(120_000);
  });

  test("with no answer and no dispute for 48 hours, the sweeper completes it and refunds the deposit", async () => {
    const id = await returned();
    await prisma.booking.update({ where: { id }, data: { returnedAt: new Date(Date.now() - 49 * HOUR) } });
    expect((await viewAs("owner", id)).allowedActions).toEqual(["complete"]);
    expect(errorOf(await post("renter", `/bookings/${id}/dispute`, { reason: "Too late to complain now" }))).toBe("DISPUTE_WINDOW_CLOSED");

    expect(await completeUndisputedReturns(new Date(), ours())).toBe(1);
    expect(await completeUndisputedReturns(new Date(), ours())).toBe(0);
    const booking = await viewAs("renter", id);
    expect(booking.status).toBe("completed");
    expect(booking.timeline.at(-1)).toMatchObject({ from: "returned", to: "completed", by: "system", note: "no problem reported in 48 hours" });
    expect(await prisma.payment.findUnique({ where: { idempotencyKey: `deposit_refund:${id}` } })).toMatchObject({ amountPaise: DEPOSIT });
  });
});

describe("disputes", () => {
  test("the owner must claim part of the deposit; while open the owner can't complete; an admin decides", async () => {
    const id = await returned();
    expect(errorOf(await post("owner", `/bookings/${id}/dispute`, { reason: "Scratched lens on return" }))).toBe("VALIDATION_FAILED");
    expect(errorOf(await post("owner", `/bookings/${id}/dispute`, { reason: "Scratched lens on return", claimPaise: DEPOSIT + 1 }))).toBe("VALIDATION_FAILED");
    expect(errorOf(await post("owner", `/bookings/${id}/dispute`, { reason: "short" }))).toBe("VALIDATION_FAILED");

    const res = await post("owner", `/bookings/${id}/dispute`, { reason: "Scratched lens on return", claimPaise: 200_000 });
    expect(res.status).toBe(200);
    expect(parsed(res)).toMatchObject({ status: "disputed", allowedActions: ["add_photo"], dispute: { status: "open", openedBy: "owner", claimPaise: 200_000 } });
    expect((await viewAs("renter", id)).tracker.next).toMatchObject({ who: "admin" });
    expect(errorOf(await post("owner", `/bookings/${id}/complete`))).toBe("DISPUTE_OPEN");
    // Evidence can still be added while it's reviewed.
    expect((await addPhotos("renter", id, "return")).status).toBe(201);

    // The admin finds it in the open queue, with the evidence on its booking page.
    const open = await request(app).get(api("/admin/disputes?status=open&limit=50")).set(as("admin"));
    expect(open.status).toBe(200);
    const queued = (open.body as { data: { id: string; dispute: { openedBy: string; claimPaise: number } }[] }).data.find((row) => row.id === id);
    expect(queued?.dispute).toMatchObject({ openedBy: "owner", claimPaise: 200_000 });
    const detail = await request(app).get(api(`/admin/bookings/${id}`)).set(as("admin"));
    expect((detail.body as { photos: { stage: string; by: string }[] }).photos).toContainEqual(expect.objectContaining({ stage: "return", by: "renter" }));
    expect((await request(app).get(api("/admin/disputes")).set(as("owner"))).status).toBe(403);

    expect((await post("owner", `/admin/bookings/${id}/dispute/resolve`, { ownerKeepsPaise: 100_000 })).status).toBe(403);
    const resolved = await post("admin", `/admin/bookings/${id}/dispute/resolve`, { ownerKeepsPaise: 100_000, note: "Minor scratch" });
    expect(resolved.status).toBe(200);
    expect(resolved.body).toEqual({ id, status: "completed", refundPaise: DEPOSIT - 100_000, claimPaise: 100_000 });
    expect(errorOf(await post("admin", `/admin/bookings/${id}/dispute/resolve`, { ownerKeepsPaise: 0 }))).toBe("INVALID_TRANSITION");
    const stillOpen = await request(app).get(api("/admin/disputes?status=open&limit=50")).set(as("admin"));
    expect((stillOpen.body as { data: { id: string }[] }).data.map((row) => row.id)).not.toContain(id);

    const booking = await viewAs("owner", id);
    expect(booking).toMatchObject({ status: "completed", dispute: { status: "resolved", ownerKeepsPaise: 100_000 } });
    expect(booking.timeline.at(-1)).toMatchObject({ from: "disputed", to: "completed", by: "admin" });
  });

  test("the renter can dispute too, without a claim", async () => {
    const id = await returned();
    const res = await post("renter", `/bookings/${id}/dispute`, { reason: "The late fee looks wrong to me" });
    expect(parsed(res).dispute).toMatchObject({ openedBy: "renter", claimPaise: 0 });
    await settleBackground();
    expect(mailFor(parsed(res).code).some((mail) => mail.subject.startsWith("A problem was reported"))).toBe(true);
  });
});

describe("reviews", () => {
  test("after completion each side reviews once; ratings update the owner and the item", async () => {
    const id = await returned();
    expect(errorOf(await post("renter", `/bookings/${id}/reviews`, { rating: 5 }))).toBe("INVALID_TRANSITION");
    await post("owner", `/bookings/${id}/complete`);

    expect(errorOf(await post("renter", `/bookings/${id}/reviews`, { rating: 6 }))).toBe("VALIDATION_FAILED");
    const res = await post("renter", `/bookings/${id}/reviews`, { rating: 4, text: "Clean camera, easy pickup." });
    expect(res.status).toBe(201);
    const mine = parsed(res);
    expect(mine.reviews.mine).toMatchObject({ rating: 4, text: "Clean camera, easy pickup." });
    expect(mine.allowedActions).toEqual([]);
    expect(mine.tracker.steps.every((one) => one.state === "done")).toBe(true);
    expect(mine.tracker.next).toBeNull();
    expect(errorOf(await post("renter", `/bookings/${id}/reviews`, { rating: 5 }))).toBe("ALREADY_REVIEWED");

    // Hidden from the owner until they write theirs.
    const owner = await viewAs("owner", id);
    expect(owner.reviews).toMatchObject({ mine: null, theirs: null, theirsWritten: true });
    expect(owner.tracker.next).toMatchObject({ action: "review", label: "Rate the renter" });
    const both = parsed(await post("owner", `/bookings/${id}/reviews`, { rating: 5 }));
    expect(both.reviews.theirs).toMatchObject({ rating: 4 });
    expect((await viewAs("renter", id)).reviews.theirs).toMatchObject({ rating: 5 });

    const item = await prisma.item.findFirstOrThrow({ where: { reviews: { some: { bookingId: id } } }, select: { ratingAvg: true, ratingCount: true } });
    expect(item.ratingCount).toBe(1);
    expect(item.ratingAvg?.toNumber()).toBe(4);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: users.renter.id } })).ratingAvg?.toNumber()).toBe(5);
  });

  test("the window closes 14 days after completion", async () => {
    const id = await returned();
    await post("owner", `/bookings/${id}/complete`);
    await prisma.booking.update({ where: { id }, data: { completedAt: new Date(Date.now() - 15 * 24 * HOUR) } });
    const booking = await viewAs("renter", id);
    expect(booking.allowedActions).toEqual([]);
    expect(booking.tracker.next).toBeNull();
    expect(errorOf(await post("renter", `/bookings/${id}/reviews`, { rating: 5 }))).toBe("REVIEW_WINDOW_CLOSED");
  });
});

describe("reminders", () => {
  test("the day before pickup both sides get one email, once", async () => {
    const id = await paidBooking(1);
    const { code } = await viewAs("renter", id);
    const morning = new Date(`${todayInKolkata()}T10:00:00+05:30`);
    expect(await sendDueReminders(new Date(`${todayInKolkata()}T07:00:00+05:30`), { id })).toBe(0);
    expect(await sendDueReminders(morning, { id })).toBe(1);
    expect(await sendDueReminders(morning, { id })).toBe(0);
    await settleBackground();
    expect(mailFor(code).filter((mail) => mail.subject.startsWith("Pickup tomorrow"))).toHaveLength(2);
  });

  test("24 and 2 hours before the return is due, then once when overdue", async () => {
    const id = await pickedUp();
    const { code } = await viewAs("renter", id);
    const due = returnDueAt(day(3)).getTime();
    // Picked up days before, so the 24-hour reminder isn't skipped.
    await prisma.booking.update({ where: { id }, data: { pickedUpAt: new Date(due - 3 * 24 * HOUR) } });
    expect(await sendDueReminders(new Date(due - 30 * HOUR), { id })).toBe(0);
    expect(await sendDueReminders(new Date(due - 23 * HOUR), { id })).toBe(1);
    expect(await sendDueReminders(new Date(due - 22 * HOUR), { id })).toBe(0);
    expect(await sendDueReminders(new Date(due - HOUR), { id })).toBe(1);
    expect(await sendDueReminders(new Date(due + HOUR), { id })).toBe(1);
    expect(await sendDueReminders(new Date(due + 5 * HOUR), { id })).toBe(0);
    await settleBackground();
    const subjects = mailFor(code).map((mail) => `${mail.to.split("-")[2] ?? ""}:${mail.subject}`);
    expect(subjects.filter((subject) => subject.includes("by 8 pm"))).toHaveLength(1);
    expect(subjects.filter((subject) => subject.includes("2 hours left"))).toHaveLength(1);
    expect(subjects.filter((subject) => subject.endsWith("is overdue"))).toEqual([`renter:Booking ${code} is overdue`, `owner:Booking ${code} is overdue`]);
    expect((await viewAs("renter", id)).tracker.next?.label).toMatch(/^Return it by/);
  });

  test("the sweep runs everything in one pass", async () => {
    await expect(runTrackingSweep(new Date(), ours())).resolves.toEqual({ reminders: expect.any(Number) as unknown, completed: 0 });
  });
});

describe("my bookings", () => {
  test("each row carries its current step and what's next", async () => {
    const id = await paidBooking(9);
    const res = await request(app).get(api("/me/bookings?role=renter&tab=upcoming")).set(as("renter"));
    const row = z
      .object({ data: z.array(z.object({ id: z.string(), tracker: z.object({ current: z.string().nullable(), next: nextBody }) })) })
      .parse(res.body)
      .data.find((one) => one.id === id);
    expect(row?.tracker).toMatchObject({ current: "picked_up", next: { who: "both", label: expect.stringMatching(/^Pickup on /) as unknown } });
  });
});
