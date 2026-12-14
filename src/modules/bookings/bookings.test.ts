/** Booking flow up to payment, and saved addresses. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../../app.ts";
import { settleBackground } from "../../lib/background.ts";
import { prisma } from "../../lib/db.ts";
import { addDays, todayInKolkata, toDbDate } from "../../lib/dates.ts";
import { testOutbox } from "../../lib/mailer.ts";
import { resetRateLimits } from "../../middlewares/rate-limit.ts";
import { issueRefreshToken, signAccessToken } from "../auth/tokens.ts";
import { expireStaleBookings, MAX_OPEN_REQUESTS } from "./bookings.service.ts";

const app = createApp();
const run = randomUUID().slice(0, 8);
const day = (n: number) => addDays(todayInKolkata(), n);
const api = (path: string) => `/api/v1${path}`;

const users: Record<"owner" | "renter" | "renter2" | "stranger" | "unverified", { id: string; token: string }> = {
  owner: { id: "", token: "" },
  renter: { id: "", token: "" },
  renter2: { id: "", token: "" },
  stranger: { id: "", token: "" },
  unverified: { id: "", token: "" },
};
let groupId = "";
let categoryId = "";
let itemId = "";
let itemSlug = "";
let pickupOnlyItemId = "";

const errorOf = (res: request.Response) => z.object({ error: z.object({ code: z.string(), message: z.string() }) }).parse(res.body).error;

const bookingBody = z.object({
  id: z.uuid(),
  code: z.string().regex(/^RX-[A-HJ-NP-Z2-9]{6}$/),
  role: z.enum(["renter", "owner"]),
  status: z.string(),
  from: z.string(),
  to: z.string(),
  days: z.number(),
  handover: z.enum(["pickup", "delivery"]),
  totalPaise: z.number(),
  payoutPaise: z.number().nullable(),
  expiresAt: z.string().nullable(),
  item: z.object({ id: z.uuid(), slug: z.string(), title: z.string(), area: z.string(), coverPhotoUrl: z.string().nullable() }),
  otherParty: z.object({ id: z.uuid(), name: z.string().nullable(), phone: z.string().nullable() }),
  price: z.object({
    ratePaise: z.number(),
    rentPaise: z.number(),
    serviceFeePaise: z.number(),
    deliveryFeePaise: z.number(),
    depositPaise: z.number(),
    totalPaise: z.number(),
    commissionPaise: z.number().nullable(),
    payoutPaise: z.number().nullable(),
  }),
  deliveryAddress: z.record(z.string(), z.unknown()).nullable(),
  reason: z.string().nullable(),
  cancelledBy: z.string().nullable(),
  allowedActions: z.array(z.string()),
  timeline: z.array(z.object({ from: z.string().nullable(), to: z.string(), by: z.string(), note: z.string().nullable(), at: z.string() })),
});
const bookingOf = (res: request.Response) => bookingBody.parse(res.body);
const listBody = z.object({ data: z.array(z.object({ id: z.uuid(), status: z.string(), role: z.string() })), nextCursor: z.string().nullable() });

const as = (who: keyof typeof users) => ({ Authorization: `Bearer ${users[who].token}` });
const book = (who: keyof typeof users, body: Record<string, unknown>) => request(app).post(api("/bookings")).set(as(who)).send(body);
const act = (who: keyof typeof users, id: string, action: string, body: Record<string, unknown> = {}) =>
  request(app).post(api(`/bookings/${id}/${action}`)).set(as(who)).send(body);
const view = (who: keyof typeof users, id: string) => request(app).get(api(`/bookings/${id}`)).set(as(who));

/** Each test rents its own dates far enough apart that tests don't collide. */
const pickup = (from: number, days = 3) => ({ itemId, from: day(from), to: day(from + days), handover: "pickup" });

async function makeItem(extra: Record<string, unknown> = {}) {
  return prisma.item.create({
    data: {
      ownerId: users.owner.id,
      categoryId,
      slug: `test-book-item-${run}-${randomUUID().slice(0, 6)}`,
      title: `Test Booking Camera ${run}`,
      description: "A camera for booking tests.",
      condition: "good",
      price1dPaise: 100_000,
      price3dPaise: 80_000,
      price7dPaise: 60_000,
      depositPaise: 500_000,
      deliveryFeePaise: 20_000,
      deliveryRadiusKm: 10,
      minDays: 1,
      maxDays: 14,
      area: "Satellite",
      lat: 23.0258,
      lng: 72.5244,
      pickupInstructions: "Gate 2, call first.",
      status: "live",
      ...extra,
    },
  });
}

beforeAll(async () => {
  const group = await prisma.categoryGroup.create({ data: { slug: `test-book-group-${run}`, name: "Booking Test Group", position: 97 } });
  groupId = group.id;
  categoryId = (await prisma.category.create({ data: { groupId, slug: `test-book-cat-${run}`, name: "Booking Test", specSchema: [] } })).id;

  for (const who of Object.keys(users) as (keyof typeof users)[]) {
    const user = await prisma.user.create({
      data: {
        email: `test-book-${who}-${run}@rentxplay.test`,
        name: `Test ${who}`,
        phone: `+9198${run.replace(/\D/g, "").padEnd(4, "0").slice(0, 4)}${String(Object.keys(users).indexOf(who)).padStart(4, "0")}`,
        emailVerifiedAt: who === "unverified" ? null : new Date(),
      },
    });
    users[who] = { id: user.id, token: await signAccessToken(user.id, "user", (await issueRefreshToken(user.id)).sessionId) };
  }
  const item = await makeItem();
  itemId = item.id;
  itemSlug = item.slug;
  pickupOnlyItemId = (await makeItem({ deliveryFeePaise: null, deliveryRadiusKm: null })).id;
});

beforeEach(() => {
  resetRateLimits();
  testOutbox.length = 0;
});

afterAll(async () => {
  await settleBackground();
  const ids = Object.values(users).map((user) => user.id);
  await prisma.booking.deleteMany({ where: { OR: [{ renterId: { in: ids } }, { ownerId: { in: ids } }] } });
  await prisma.item.deleteMany({ where: { categoryId } });
  await prisma.category.deleteMany({ where: { id: categoryId } });
  await prisma.categoryGroup.deleteMany({ where: { id: groupId } });
  await prisma.address.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

const home = { label: "Home", line1: "12 Shanti Nagar", area: "Bodakdev", pincode: "380054", lat: 23.04, lng: 72.51 };

describe("saved addresses", () => {
  test("save, list and delete; only your own; fields checked", async () => {
    const bad = await request(app).post(api("/me/addresses")).set(as("renter")).send({ ...home, pincode: "012345", lat: 200 });
    expect(bad.status).toBe(400);
    expect(Object.keys((bad.body as { error: { fields: object } }).error.fields).sort()).toEqual(["lat", "pincode"]);

    const created = await request(app).post(api("/me/addresses")).set(as("renter")).send({ ...home, line2: "" });
    expect(created.status).toBe(201);
    const address = z.object({ id: z.uuid(), label: z.string(), line2: z.null() }).parse(created.body);

    const list = await request(app).get(api("/me/addresses")).set(as("renter"));
    expect(z.object({ data: z.array(z.object({ id: z.string() })) }).parse(list.body).data.map((a) => a.id)).toContain(address.id);

    const theirs = await request(app).get(api("/me/addresses")).set(as("stranger"));
    expect(z.object({ data: z.array(z.unknown()) }).parse(theirs.body).data).toHaveLength(0);

    expect((await request(app).delete(api(`/me/addresses/${address.id}`)).set(as("stranger"))).status).toBe(404);
    expect((await request(app).delete(api(`/me/addresses/${address.id}`)).set(as("renter"))).status).toBe(204);
    expect((await request(app).delete(api(`/me/addresses/${address.id}`)).set(as("renter"))).status).toBe(404);
    expect((await request(app).get(api("/me/addresses"))).status).toBe(401);
  });
});

describe("requesting a booking", () => {
  test("gates: login, verified email, own item, delivery needs an address, item must offer delivery", async () => {
    expect((await request(app).post(api("/bookings")).send(pickup(2))).status).toBe(401);
    expect(errorOf(await book("unverified", pickup(2))).code).toBe("EMAIL_NOT_VERIFIED");

    const own = await book("owner", pickup(2));
    expect([own.status, errorOf(own).code]).toEqual([422, "CANNOT_BOOK_OWN_ITEM"]);

    const noAddress = await book("renter", { ...pickup(2), handover: "delivery" });
    expect([noAddress.status, errorOf(noAddress).code]).toEqual([400, "VALIDATION_FAILED"]);

    const noDelivery = await book("renter", { ...pickup(2), itemId: pickupOnlyItemId, handover: "delivery", addressId: randomUUID() });
    expect([noDelivery.status, errorOf(noDelivery).code]).toEqual([422, "DELIVERY_NOT_OFFERED"]);

    const past = await book("renter", pickup(-2));
    expect(past.status).toBe(400);

    const missing = await book("renter", { ...pickup(2), itemId: "no-such-item" });
    expect([missing.status, errorOf(missing).code]).toEqual([404, "NOT_FOUND"]);
  });

  test("a pickup request: server prices, owner emailed, repeat returns the same request", async () => {
    // By slug, 3 days at the 3+ day rate.
    const res = await book("renter", { ...pickup(20), itemId: itemSlug, price: 1 });
    expect(res.status).toBe(201);
    const booking = bookingOf(res);
    expect(booking).toMatchObject({ role: "renter", status: "requested", days: 3, handover: "pickup", allowedActions: ["cancel"] });
    expect(booking.price).toEqual({
      ratePaise: 80_000,
      rentPaise: 240_000,
      serviceFeePaise: 24_000,
      deliveryFeePaise: 0,
      depositPaise: 500_000,
      totalPaise: 764_000,
      commissionPaise: null,
      payoutPaise: null,
    });
    expect(booking.otherParty.phone).toBeNull();
    expect(booking.timeline).toEqual([expect.objectContaining({ from: null, to: "requested", by: "renter" })]);
    const expires = Date.parse(booking.expiresAt ?? "");
    expect(expires - Date.now()).toBeGreaterThan(23 * 3_600_000);

    const again = await book("renter", { ...pickup(20), itemId: itemSlug });
    expect([again.status, bookingOf(again).id]).toEqual([200, booking.id]);

    await settleBackground();
    expect(testOutbox.map((email) => email.to)).toEqual([`test-book-owner-${run}@rentxplay.test`]);
    expect(testOutbox[0]?.subject).toContain("New rental request");

    const asOwner = bookingOf(await view("owner", booking.id));
    expect(asOwner).toMatchObject({ role: "owner", allowedActions: ["approve", "reject"] });
    expect(asOwner.price.commissionPaise).toBe(12_000);
    expect(asOwner.price.payoutPaise).toBe(228_000);
  });

  test("a delivery request copies the address; the owner sees only area and pincode before payment", async () => {
    const saved = await request(app).post(api("/me/addresses")).set(as("renter")).send(home);
    const addressId = z.object({ id: z.uuid() }).parse(saved.body).id;

    const res = await book("renter", { ...pickup(30, 2), handover: "delivery", addressId });
    expect(res.status).toBe(201);
    const booking = bookingOf(res);
    expect(booking.price.deliveryFeePaise).toBe(20_000);
    expect(booking.deliveryAddress).toMatchObject({ line1: "12 Shanti Nagar", pincode: "380054" });
    expect(bookingOf(await view("owner", booking.id)).deliveryAddress).toEqual({ area: "Bodakdev", pincode: "380054" });

    // Deleting the saved address doesn't change the booking.
    await request(app).delete(api(`/me/addresses/${addressId}`)).set(as("renter"));
    expect(bookingOf(await view("renter", booking.id)).deliveryAddress).toMatchObject({ line1: "12 Shanti Nagar" });

    const notMine = await book("renter2", { ...pickup(30, 2), handover: "delivery", addressId });
    expect(notMine.status).toBe(404);
  });

  test(`at most ${MAX_OPEN_REQUESTS} requests waiting per renter`, async () => {
    const item = await makeItem({ maxDays: 1 });
    for (let i = 0; i < MAX_OPEN_REQUESTS; i += 1) {
      const res = await book("renter2", { itemId: item.id, from: day(100 + i), to: day(101 + i), handover: "pickup" });
      expect(res.status).toBe(201);
    }
    const over = await book("renter2", { itemId: item.id, from: day(150), to: day(151), handover: "pickup" });
    expect([over.status, errorOf(over).code]).toEqual([409, "TOO_MANY_OPEN_REQUESTS"]);
    await prisma.booking.updateMany({ where: { renterId: users.renter2.id, itemId: item.id }, data: { status: "cancelled" } });
  });
});

describe("reading bookings", () => {
  test("only the renter and owner can open a booking; lists by side and tab", async () => {
    const booking = bookingOf(await book("renter", pickup(40)));
    expect((await view("stranger", booking.id)).status).toBe(404);
    expect((await view("renter", "not-a-uuid")).status).toBe(404);
    expect((await view("renter", randomUUID())).status).toBe(404);

    const renterList = listBody.parse((await request(app).get(api("/me/bookings?tab=requested")).set(as("renter"))).body);
    expect(renterList.data.map((b) => b.id)).toContain(booking.id);
    const ownerList = listBody.parse((await request(app).get(api("/me/bookings?role=owner&tab=requests")).set(as("owner"))).body);
    expect(ownerList.data.find((b) => b.id === booking.id)?.role).toBe("owner");
    const ownerPast = listBody.parse((await request(app).get(api("/me/bookings?role=owner&tab=past")).set(as("owner"))).body);
    expect(ownerPast.data.map((b) => b.id)).not.toContain(booking.id);
    const strangerList = listBody.parse((await request(app).get(api("/me/bookings")).set(as("stranger"))).body);
    expect(strangerList.data).toHaveLength(0);

    const page = listBody.parse((await request(app).get(api("/me/bookings?limit=1")).set(as("renter"))).body);
    expect(page.data).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();

    // "requests" is an owner tab, not a renter one.
    expect((await request(app).get(api("/me/bookings?tab=requests")).set(as("renter"))).status).toBe(400);
    expect((await request(app).get(api("/me/bookings?role=admin")).set(as("renter"))).status).toBe(400);
  });
});

describe("owner and renter actions", () => {
  test("approve holds the dates, expires overlapping requests, and blocks new ones", async () => {
    const first = bookingOf(await book("renter", pickup(50, 4)));
    const overlapping = bookingOf(await book("renter2", pickup(52, 3)));
    const after = bookingOf(await book("renter2", pickup(54, 2))); // starts on the return day: no overlap

    const byRenter = await act("renter", first.id, "approve");
    expect([byRenter.status, errorOf(byRenter).code]).toEqual([403, "FORBIDDEN"]);
    expect((await act("stranger", first.id, "approve")).status).toBe(404);

    await settleBackground();
    testOutbox.length = 0;
    const approved = await act("owner", first.id, "approve");
    expect(approved.status).toBe(200);
    const body = bookingOf(approved);
    expect(body).toMatchObject({ status: "approved", allowedActions: ["cancel"] });
    expect(Date.parse(body.expiresAt ?? "") - Date.now()).toBeLessThanOrEqual(30 * 60_000);

    const other = bookingOf(await view("renter2", overlapping.id));
    expect(other.status).toBe("expired");
    expect(other.timeline.at(-1)).toMatchObject({ to: "expired", by: "system", note: "dates taken" });
    expect(bookingOf(await view("renter2", after.id)).status).toBe("requested");

    await settleBackground();
    expect(testOutbox.map((email) => email.subject).sort()).toEqual([
      `Your booking ${overlapping.code} expired`,
      `Your request for Test Booking Camera ${run} was approved`,
    ]);

    const taken = await book("stranger", pickup(51, 2));
    expect([taken.status, errorOf(taken).code]).toEqual([409, "DATES_TAKEN"]);

    const twice = await act("owner", first.id, "approve");
    expect([twice.status, errorOf(twice).code]).toEqual([409, "INVALID_TRANSITION"]);
  });

  test("the database refuses a double booking even if the check is skipped", async () => {
    const booking = bookingOf(await book("renter", pickup(60, 2)));
    await act("owner", booking.id, "approve");
    const clash = prisma.booking.create({
      data: {
        code: `RX-T${run.slice(0, 5).toUpperCase()}`,
        itemId,
        renterId: users.renter2.id,
        ownerId: users.owner.id,
        startDate: toDbDate(day(61)),
        endDate: toDbDate(day(62)),
        days: 1,
        handover: "pickup",
        ratePaise: 100_000,
        rentPaise: 100_000,
        serviceFeePaise: 10_000,
        depositPaise: 500_000,
        commissionPaise: 5_000,
        totalPaise: 610_000,
        status: "approved",
      },
    });
    await expect(clash).rejects.toThrow(/bookings_no_overlap|23P01|exclusion/i);
  });

  test("reject with a reason; only while waiting", async () => {
    const booking = bookingOf(await book("renter", pickup(70)));
    await settleBackground();
    testOutbox.length = 0;
    const res = await act("owner", booking.id, "reject", { reason: "Away that week" });
    expect(bookingOf(res)).toMatchObject({ status: "rejected", reason: "Away that week", allowedActions: [] });
    await settleBackground();
    expect(testOutbox.map((email) => email.subject)).toEqual([`Your request for Test Booking Camera ${run} was declined`]);
    // The owner's words stay in the app, out of the email.
    expect(testOutbox[0]?.text).not.toContain("Away that week");

    const again = await act("owner", booking.id, "reject");
    expect([again.status, errorOf(again).code]).toEqual([409, "INVALID_TRANSITION"]);
    expect((await act("owner", booking.id, "reject", { reason: "x".repeat(501) })).status).toBe(400);
  });

  test("a listing renamed after review never puts its new title in an email", async () => {
    const booking = bookingOf(await book("renter", pickup(80)));
    // An owner edit: the new title is saved and the listing goes back to review.
    const original = await prisma.item.findUniqueOrThrow({ where: { id: itemId }, select: { title: true, status: true } });
    await prisma.item.update({ where: { id: itemId }, data: { title: "Pay a deposit at evil.example now", status: "pending_review" } });
    try {
      await settleBackground();
      testOutbox.length = 0;
      expect((await act("owner", booking.id, "reject")).status).toBe(200);
      await settleBackground();
      expect(testOutbox.map((email) => email.subject)).toEqual([`Your request for booking ${booking.code} was declined`]);
      expect(testOutbox[0]?.text).not.toContain("evil.example");
      expect(testOutbox[0]?.html).not.toContain("evil.example");
    } finally {
      await prisma.item.update({ where: { id: itemId }, data: original });
    }
  });

  test("cancel: renter before payment, owner only once approved", async () => {
    const waiting = bookingOf(await book("renter", pickup(80)));
    const ownerTry = await act("owner", waiting.id, "cancel");
    expect([ownerTry.status, errorOf(ownerTry).code]).toEqual([409, "INVALID_TRANSITION"]);
    const byRenter = bookingOf(await act("renter", waiting.id, "cancel", { reason: "Plans changed" }));
    expect(byRenter).toMatchObject({ status: "cancelled", cancelledBy: "renter", reason: "Plans changed" });

    const approved = bookingOf(await book("renter", pickup(85)));
    await act("owner", approved.id, "approve");
    await settleBackground();
    testOutbox.length = 0;
    const byOwner = bookingOf(await act("owner", approved.id, "cancel"));
    expect(byOwner).toMatchObject({ status: "cancelled", cancelledBy: "owner" });
    await settleBackground();
    expect(testOutbox.map((email) => email.to)).toEqual([`test-book-renter-${run}@rentxplay.test`]);

    // Dates are free again.
    expect((await book("renter2", pickup(85))).status).toBe(201);
    expect((await act("renter", approved.id, "cancel")).status).toBe(409);

    // Paid bookings cancel with refunds (payments.test.ts); once picked up, only support can.
    await prisma.booking.update({ where: { id: waiting.id }, data: { status: "picked_up" } });
    const started = await act("renter", waiting.id, "cancel");
    expect([started.status, errorOf(started).code]).toEqual([409, "CANCEL_AFTER_PICKUP_UNAVAILABLE"]);
  });
});

describe("expiry", () => {
  test("unanswered requests and unpaid approvals expire, once, with an email", async () => {
    const waiting = bookingOf(await book("renter", pickup(90)));
    const approved = bookingOf(await book("renter", pickup(95)));
    await act("owner", approved.id, "approve");
    await settleBackground();
    await prisma.booking.updateMany({ where: { id: { in: [waiting.id, approved.id] } }, data: { expiresAt: new Date(Date.now() - 1000) } });
    testOutbox.length = 0;

    // Opening the booking expires it straight away.
    const opened = bookingOf(await view("owner", waiting.id));
    expect(opened.status).toBe("expired");
    expect(opened.timeline.at(-1)).toMatchObject({ by: "system", note: "no answer in time" });
    const late = await act("owner", waiting.id, "approve");
    expect([late.status, errorOf(late).code]).toEqual([409, "INVALID_TRANSITION"]);

    expect(await expireStaleBookings({ renterId: users.renter.id })).toBe(1);
    expect(await expireStaleBookings({ renterId: users.renter.id })).toBe(0);
    expect(bookingOf(await view("renter", approved.id)).timeline.at(-1)).toMatchObject({ note: "not paid in time" });

    await settleBackground();
    expect(testOutbox.map((email) => email.subject).sort()).toEqual([`Your booking ${approved.code} expired`, `Your booking ${waiting.code} expired`].sort());
  });
});
