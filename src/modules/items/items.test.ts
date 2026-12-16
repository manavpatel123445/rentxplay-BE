/**
 * Catalogue and item browsing tests (Jest + Supertest) against the local database. Each run creates
 * its own category, users, items and bookings with random slugs, filters to them, and deletes them.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../../app.ts";
import type { BookingStatus } from "../../generated/prisma/enums.ts";
import { addDays, todayInKolkata, toDbDate } from "../../lib/dates.ts";
import { prisma } from "../../lib/db.ts";
import { resetRateLimits } from "../../middlewares/rate-limit.ts";
import { issueRefreshToken, signAccessToken } from "../auth/tokens.ts";

const app = createApp();
const run = randomUUID().slice(0, 8);

// Pin "now" to 12:00 India time today (only Date; timers stay real), so `today` here and the API's
// today can't drift apart if a run crosses midnight in India.
const today = todayInKolkata();
jest.useFakeTimers({
  now: Date.parse(`${today}T06:30:00Z`),
  advanceTimers: true,
  doNotFake: ["hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
});
const day = (n: number) => addDays(today, n);

const SATELLITE = { lat: 23.0258, lng: 72.5244 };
const BODAKDEV = { lat: 23.0396, lng: 72.5066 }; // about 2.4 km from Satellite
const MANINAGAR = { lat: 22.9962, lng: 72.603 }; // about 9 km from Satellite

// ── Response contracts ──────────────────────────────────────────────────────

const quoteBody = z.strictObject({
  days: z.number().int(),
  ratePaise: z.number().int(),
  rentPaise: z.number().int(),
  serviceFeePaise: z.number().int(),
  deliveryFeePaise: z.number().int(),
  depositPaise: z.number().int(),
  totalPaise: z.number().int(),
});
const cardFields = {
  id: z.uuid(),
  slug: z.string(),
  title: z.string(),
  category: z.strictObject({ slug: z.string(), name: z.string() }),
  coverPhotoUrl: z.url().nullable(),
  pricesPaise: z.strictObject({ oneDay: z.number(), threePlus: z.number(), sevenPlus: z.number() }),
  deliveryFeePaise: z.number().nullable(),
  depositPaise: z.number().int(),
  minDays: z.number().int(),
  maxDays: z.number().int(),
  owner: z.strictObject({ id: z.uuid(), name: z.string().nullable(), verified: z.boolean() }),
  area: z.string(),
  distanceKm: z.null(),
  rating: z.number().nullable(),
  reviewCount: z.number().int(),
  popular: z.boolean(),
};
const cardBody = z.strictObject({
  ...cardFields,
  quote: z.strictObject({ days: z.number(), ratePaise: z.number(), rentPaise: z.number() }).optional(),
  unavailable: z.array(z.strictObject({ from: z.iso.date(), to: z.iso.date() })),
});
const pageBody = z.strictObject({ data: z.array(cardBody), nextCursor: z.string().nullable() });
// Strict: fails if the exact location, pickup instructions or owner contact details ever leak.
const detailBody = z.strictObject({
  ...cardFields,
  description: z.string(),
  inTheBox: z.array(z.string()),
  condition: z.enum(["like_new", "good", "fair"]),
  specs: z.record(z.string(), z.unknown()),
  photos: z.array(z.strictObject({ url: z.url(), width: z.number().nullable(), height: z.number().nullable() })),
  depositPaise: z.number().int(),
  deliveryRadiusKm: z.number().nullable(),
  minDays: z.number().int(),
  maxDays: z.number().int(),
  rulesNote: z.string().nullable(),
  owner: z.strictObject({
    id: z.uuid(),
    name: z.string().nullable(),
    area: z.string().nullable(),
    rating: z.number().nullable(),
    reviewCount: z.number().int(),
    rentals: z.number().int(),
    verified: z.boolean(),
    replyHours: z.number().nullable(),
  }),
  reviews: z.array(z.unknown()),
});
const availabilityBody = z.strictObject({
  from: z.string(),
  to: z.string(),
  unavailable: z.array(z.strictObject({ from: z.string(), to: z.string() })),
});
const categoriesBody = z.strictObject({
  data: z.array(
    z.strictObject({
      slug: z.string(),
      name: z.string(),
      categories: z.array(
        z.strictObject({ id: z.uuid(), slug: z.string(), name: z.string(), specSchema: z.unknown(), rulesNote: z.string().nullable() }),
      ),
    }),
  ),
});
const errorBody = z.strictObject({
  error: z.strictObject({ code: z.string(), message: z.string(), fields: z.record(z.string(), z.string()).optional() }),
});
const errorOf = (res: request.Response) => errorBody.parse(res.body).error;

// ── Fixtures ────────────────────────────────────────────────────────────────

const groupSlug = `test-group-${run}`;
const categorySlug = `test-cat-${run}`;
const slugs = { alpha: `test-alpha-${run}`, beta: `test-beta-${run}`, paused: `test-paused-${run}` };
const ids = { alpha: "", beta: "", paused: "", renter: "", nearAddress: "", farAddress: "", strangerAddress: "" };
let renterToken = "";

const newUser = (name: string) =>
  prisma.user.create({ data: { email: `test-items-${name}-${run}@rentxplay.test`, passwordHash: "not-used", name } });

/** A booking row that satisfies the money CHECK constraints. */
async function addBooking(itemId: string, ownerId: string, from: number, to: number, status: BookingStatus) {
  const days = to - from;
  await prisma.booking.create({
    data: {
      code: `RX-T${randomUUID().slice(0, 8)}`,
      itemId,
      ownerId,
      renterId: ids.renter,
      startDate: toDbDate(day(from)),
      endDate: toDbDate(day(to)),
      days,
      handover: "pickup",
      ratePaise: 25000,
      rentPaise: 25000 * days,
      serviceFeePaise: 2500 * days,
      depositPaise: 100000,
      commissionPaise: 1250 * days,
      totalPaise: 27500 * days + 100000,
      status,
    },
  });
}

beforeAll(async () => {
  const group = await prisma.categoryGroup.create({ data: { slug: groupSlug, name: "Test group", position: 99 } });
  const category = await prisma.category.create({
    data: {
      groupId: group.id,
      slug: categorySlug,
      name: "Test category",
      specSchema: [{ key: "sensor", label: "Sensor", type: "text" }],
      rulesNote: "Return it clean.",
    },
  });
  const owner = await prisma.user.create({
    data: {
      email: `test-items-owner-${run}@rentxplay.test`,
      passwordHash: "not-used",
      name: "Owner T.",
      area: "Satellite",
      kycStatus: "verified",
      replyHours: 2,
    },
  });
  const [renter, stranger] = await Promise.all([newUser("renter"), newUser("stranger")]);
  ids.renter = renter.id;
  renterToken = await signAccessToken(renter.id, "user", (await issueRefreshToken(renter.id)).sessionId);

  const address = (userId: string, label: string, point: { lat: number; lng: number }) =>
    prisma.address.create({ data: { userId, label, line1: "1 Test Road", area: "Test", pincode: "380015", ...point } });
  const [near, far, strangers] = await Promise.all([
    address(renter.id, "Near", BODAKDEV),
    address(renter.id, "Far", MANINAGAR),
    address(stranger.id, "Theirs", BODAKDEV),
  ]);
  ids.nearAddress = near.id;
  ids.farAddress = far.id;
  ids.strangerAddress = strangers.id;

  const base = {
    ownerId: owner.id,
    categoryId: category.id,
    description: "A test listing.",
    condition: "good" as const,
    area: "Satellite",
    ...SATELLITE,
    pickupInstructions: "Ring the bell.",
  };
  const alpha = await prisma.item.create({
    data: {
      ...base,
      slug: slugs.alpha,
      title: "Alpha camera",
      description: "Mirrorless camera with a zoom lens.",
      inTheBox: ["Body", "Lens"],
      specs: { sensor: "Full frame" },
      price1dPaise: 50000,
      price3dPaise: 40000,
      price7dPaise: 30000,
      depositPaise: 500000,
      deliveryFeePaise: 10000,
      deliveryRadiusKm: 5,
      minDays: 1,
      maxDays: 14,
      popular: true,
      photos: { create: [{ s3Key: `items/${slugs.alpha}/1.webp`, position: 1 }, { s3Key: `items/${slugs.alpha}/0.webp`, position: 0 }] },
      blocks: { create: { fromDate: toDbDate(day(10)), toDate: toDbDate(day(12)), reason: "Private reason" } },
    },
  });
  const beta = await prisma.item.create({
    data: {
      ...base,
      slug: slugs.beta,
      title: "Beta tent",
      price1dPaise: 30000,
      price3dPaise: 25000,
      price7dPaise: 20000,
      depositPaise: 100000,
      minDays: 2,
      maxDays: 7,
    },
  });
  const paused = await prisma.item.create({
    data: { ...base, slug: slugs.paused, title: "Paused alpha", price1dPaise: 1000, price3dPaise: 1000, price7dPaise: 1000, depositPaise: 0, status: "paused" },
  });
  ids.alpha = alpha.id;
  ids.beta = beta.id;
  ids.paused = paused.id;

  await addBooking(beta.id, owner.id, 20, 23, "approved");
  await addBooking(alpha.id, owner.id, 30, 32, "requested"); // a request alone holds no dates
});

beforeEach(() => {
  resetRateLimits();
});

afterAll(async () => {
  const itemIds = [ids.alpha, ids.beta, ids.paused].filter(Boolean);
  await prisma.booking.deleteMany({ where: { itemId: { in: itemIds } } });
  await prisma.item.deleteMany({ where: { id: { in: itemIds } } });
  await prisma.category.deleteMany({ where: { slug: categorySlug } });
  await prisma.categoryGroup.deleteMany({ where: { slug: groupSlug } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "test-items-", endsWith: `-${run}@rentxplay.test` } } });
  await prisma.$disconnect();
  jest.useRealTimers();
});

// ── Helpers ─────────────────────────────────────────────────────────────────

const search = (params: Record<string, string | number | boolean> = {}) =>
  request(app).get("/api/v1/items").query({ category: categorySlug, ...params });
const titlesOf = (res: request.Response) => pageBody.parse(res.body).data.map((item) => item.title);

const quoteFor = (slug: string, body: Record<string, unknown>) => request(app).post(`/api/v1/items/${slug}/quote`).send(body);

// ── Tests ───────────────────────────────────────────────────────────────────

describe("GET /api/v1/categories", () => {
  test("lists active groups with their categories and spec schema, cacheable", async () => {
    const res = await request(app).get("/api/v1/categories");
    expect(res.status).toBe(200);
    expect(res.get("Cache-Control")).toBe("public, max-age=300");
    const group = categoriesBody.parse(res.body).data.find((g) => g.slug === groupSlug);
    expect(group?.categories).toEqual([
      expect.objectContaining({ slug: categorySlug, specSchema: [{ key: "sensor", label: "Sensor", type: "text" }], rulesNote: "Return it clean." }),
    ]);
  });
});

describe("GET /api/v1/items", () => {
  test("returns live items as cards, popular first; paused items never show", async () => {
    const res = await search();
    expect(res.status).toBe(200);
    const page = pageBody.parse(res.body);
    expect(page.data.map((item) => item.slug)).toEqual([slugs.alpha, slugs.beta]);
    expect(page.nextCursor).toBeNull();
    expect(page.data[0]).toMatchObject({
      coverPhotoUrl: expect.stringMatching(new RegExp(`/items/${slugs.alpha}/0\\.webp$`)),
      pricesPaise: { oneDay: 50000, threePlus: 40000, sevenPlus: 30000 },
      deliveryFeePaise: 10000,
      area: "Satellite",
    });
    expect(page.data[1]?.coverPhotoUrl).toBeNull();
  });

  test("cards carry what the list shows, booked and blocked days included, so no call per item is needed", async () => {
    const page = pageBody.parse((await search()).body);
    const [alpha, beta] = page.data;
    expect(alpha).toMatchObject({ depositPaise: expect.any(Number), minDays: expect.any(Number), maxDays: expect.any(Number), owner: { verified: expect.any(Boolean) } });
    // The same days as each item's availability, for the next 180 days.
    for (const card of [alpha, beta]) {
      const own = availabilityBody.parse((await request(app).get(`/api/v1/items/${card?.id ?? ""}/availability`).query({ from: today, to: day(180) })).body);
      expect(card?.unavailable).toEqual(own.unavailable);
    }
    expect(alpha?.unavailable).toEqual([{ from: day(10), to: day(12) }]);
    expect(beta?.unavailable).toEqual([{ from: day(20), to: day(22) }]);
  });

  test("filters by group, words in the title or description, delivery and price", async () => {
    expect(titlesOf(await search({ category: "", group: groupSlug }))).toEqual(["Alpha camera", "Beta tent"]);
    expect(titlesOf(await search({ q: "ZOOM camera" }))).toEqual(["Alpha camera"]);
    expect(titlesOf(await search({ q: "camera tent" }))).toEqual([]);
    expect(titlesOf(await search({ delivery: true }))).toEqual(["Alpha camera"]);
    expect(titlesOf(await search({ delivery: false }))).toEqual(["Beta tent"]);
    expect(titlesOf(await search({ maxPricePaise: 30000 }))).toEqual(["Beta tent"]);
  });

  test("sorts by price", async () => {
    expect(titlesOf(await search({ sort: "price" }))).toEqual(["Beta tent", "Alpha camera"]);
  });

  test("with dates, leaves out blocked and booked items and adds the rent for those days", async () => {
    // Alpha is blocked on day 10–12.
    const blocked = pageBody.parse((await search({ from: day(10), to: day(12) })).body).data;
    expect(blocked.map((item) => item.title)).toEqual(["Beta tent"]);
    expect(blocked[0]?.quote).toEqual({ days: 2, ratePaise: 30000, rentPaise: 60000 });

    // Beta is booked from day 20 and returned on day 23, which is free again.
    expect(titlesOf(await search({ from: day(19), to: day(21) }))).toEqual(["Alpha camera"]);
    expect(titlesOf(await search({ from: day(23), to: day(25) }))).toEqual(["Alpha camera", "Beta tent"]);
  });

  test("with dates, leaves out items whose minimum rental is longer", async () => {
    expect(titlesOf(await search({ from: day(40), to: day(41) }))).toEqual(["Alpha camera"]);
  });

  test("pages with an opaque cursor", async () => {
    const first = pageBody.parse((await search({ limit: 1 })).body);
    expect(first.data.map((item) => item.title)).toEqual(["Alpha camera"]);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = pageBody.parse((await search({ limit: 1, cursor: first.nextCursor ?? "" })).body);
    expect(second.data.map((item) => item.title)).toEqual(["Beta tent"]);
    expect(second.nextCursor).toBeNull();
  });

  test("every sort pages one row at a time in the same order as one big page", async () => {
    for (const sort of ["recommended", "price", "rating", "newest"]) {
      const all = titlesOf(await search({ sort }));
      const paged: string[] = [];
      let cursor: string | null = null;
      do {
        const page = pageBody.parse((await search({ sort, limit: 1, ...(cursor && { cursor }) })).body);
        paged.push(...page.data.map((item) => item.title));
        cursor = page.nextCursor;
      } while (cursor);
      expect(paged).toEqual(all);
    }
  });

  test("a listing added between pages is never repeated or skipped", async () => {
    const first = pageBody.parse((await search({ sort: "price", limit: 1 })).body);
    expect(first.data.map((item) => item.title)).toEqual(["Beta tent"]);
    // Cheaper than Beta, so it sorts before the cursor: an offset would have shown Beta again.
    await prisma.item.update({ where: { id: ids.paused }, data: { status: "live" } });
    try {
      const second = pageBody.parse((await search({ sort: "price", limit: 5, cursor: first.nextCursor ?? "" })).body);
      expect(second.data.map((item) => item.title)).toEqual(["Alpha camera"]);
    } finally {
      await prisma.item.update({ where: { id: ids.paused }, data: { status: "paused" } });
    }
  });

  test("400 with a message per field for bad filters", async () => {
    const cases: [Record<string, string | number>, string, string][] = [
      [{ from: day(3) }, "to", "Pick both dates, or neither."],
      [{ from: day(-1), to: day(2) }, "from", "Pick a pickup date from today on."],
      [{ from: day(3), to: day(3) }, "to", "Pick a return date after the pickup date."],
      [{ from: "2026-02-30", to: day(3) }, "from", "Pick a pickup date."],
      [{ sort: "distance" }, "sort", "Sort by recommended, price, rating, newest."],
      [{ limit: 51 }, "limit", "Ask for at most 50."],
      [{ cursor: "not-a-cursor" }, "cursor", "This page link no longer works. Start the search again."],
      // An old offset cursor, and a price cursor sent with another sort.
      [{ cursor: Buffer.from('{"o":20}').toString("base64url") }, "cursor", "This page link no longer works. Start the search again."],
      [
        { sort: "newest", cursor: Buffer.from(`{"k":[30000,"${randomUUID()}"]}`).toString("base64url") },
        "cursor",
        "This page link no longer works. Start the search again.",
      ],
    ];
    for (const [params, field, message] of cases) {
      const res = await search(params);
      expect(res.status).toBe(400);
      expect(errorOf(res)).toMatchObject({ code: "VALIDATION_FAILED", fields: { [field]: message } });
    }
  });
});

describe("GET /api/v1/items/:idOrSlug", () => {
  test("returns the full item by slug or id, without the exact location or pickup instructions", async () => {
    const res = await request(app).get(`/api/v1/items/${slugs.alpha}`);
    expect(res.status).toBe(200);
    const item = detailBody.parse(res.body);
    expect(item).toMatchObject({
      id: ids.alpha,
      inTheBox: ["Body", "Lens"],
      specs: { sensor: "Full frame" },
      depositPaise: 500000,
      deliveryRadiusKm: 5,
      rulesNote: "Return it clean.",
      owner: { name: "Owner T.", area: "Satellite", rentals: 0, verified: true, replyHours: 2 },
      reviews: [],
    });
    expect(item.photos.map((photo) => photo.url.split("/").pop())).toEqual(["0.webp", "1.webp"]);

    const byId = await request(app).get(`/api/v1/items/${ids.alpha}`);
    expect(detailBody.parse(byId.body).slug).toBe(slugs.alpha);
  });

  test("404 for paused, unknown and malformed ids", async () => {
    for (const idOrSlug of [slugs.paused, ids.paused, "no-such-item", randomUUID()]) {
      const res = await request(app).get(`/api/v1/items/${idOrSlug}`);
      expect(res.status).toBe(404);
      expect(errorOf(res).code).toBe("NOT_FOUND");
    }
  });
});

describe("GET /api/v1/items/:id/availability", () => {
  test("lists blocked and booked days as inclusive ranges; requests hold no dates", async () => {
    const alpha = await request(app).get(`/api/v1/items/${ids.alpha}/availability`).query({ from: today, to: day(60) });
    expect(availabilityBody.parse(alpha.body)).toEqual({ from: today, to: day(60), unavailable: [{ from: day(10), to: day(12) }] });

    // Booked day 20 → 23: the return day (23) is free, so the last unavailable day is 22.
    const beta = await request(app).get(`/api/v1/items/${slugs.beta}/availability`).query({ from: today, to: day(60) });
    expect(availabilityBody.parse(beta.body).unavailable).toEqual([{ from: day(20), to: day(22) }]);
  });

  test("defaults to the next 90 days and keeps ranges that start before the window", async () => {
    const all = availabilityBody.parse((await request(app).get(`/api/v1/items/${ids.alpha}/availability`)).body);
    expect(all).toMatchObject({ from: today, to: day(90) });

    const partial = await request(app).get(`/api/v1/items/${ids.alpha}/availability`).query({ from: day(11), to: day(11) });
    expect(availabilityBody.parse(partial.body).unavailable).toEqual([{ from: day(10), to: day(12) }]);
  });

  test("400 for a window that ends before it starts; 404 for a hidden item", async () => {
    const bad = await request(app).get(`/api/v1/items/${ids.alpha}/availability`).query({ from: day(5), to: day(4) });
    expect(bad.status).toBe(400);
    expect(errorOf(bad).fields).toEqual({ to: "Pick an end date on or after the start date." });

    expect((await request(app).get(`/api/v1/items/${ids.paused}/availability`)).status).toBe(404);
  });
});

describe("POST /api/v1/items/:id/quote", () => {
  test("prices pickup and delivery with the tier rate, 10% fee and deposit", async () => {
    const pickup = await quoteFor(slugs.alpha, { from: day(5), to: day(8), handover: "pickup" });
    expect(pickup.status).toBe(200);
    expect(quoteBody.parse(pickup.body)).toEqual({
      days: 3,
      ratePaise: 40000,
      rentPaise: 120000,
      serviceFeePaise: 12000,
      deliveryFeePaise: 0,
      depositPaise: 500000,
      totalPaise: 632000,
    });

    const delivery = await quoteFor(ids.alpha, { from: day(5), to: day(8), handover: "delivery" });
    expect(quoteBody.parse(delivery.body)).toMatchObject({ deliveryFeePaise: 10000, totalPaise: 642000 });
  });

  test("the return day of a booking is free for the next rental", async () => {
    expect((await quoteFor(slugs.beta, { from: day(23), to: day(25), handover: "pickup" })).status).toBe(200);
  });

  test("refuses rentals that break the item's rules", async () => {
    const cases: [string, Record<string, unknown>, number, string][] = [
      [slugs.alpha, { from: day(11), to: day(13), handover: "pickup" }, 409, "DATES_TAKEN"],
      [slugs.beta, { from: day(21), to: day(24), handover: "pickup" }, 409, "DATES_TAKEN"],
      [slugs.beta, { from: day(5), to: day(6), handover: "pickup" }, 422, "BELOW_MIN_DAYS"],
      [slugs.alpha, { from: day(1), to: day(16), handover: "pickup" }, 422, "ABOVE_MAX_DAYS"],
      [slugs.beta, { from: day(5), to: day(7), handover: "delivery" }, 422, "DELIVERY_NOT_OFFERED"],
      [slugs.paused, { from: day(5), to: day(7), handover: "pickup" }, 404, "NOT_FOUND"],
    ];
    for (const [slug, body, status, code] of cases) {
      const res = await quoteFor(slug, body);
      expect([res.status, errorOf(res).code]).toEqual([status, code]);
    }
  });

  test("400 for missing or past dates and a missing handover", async () => {
    const res = await quoteFor(slugs.alpha, { from: day(-1), to: day(2) });
    expect(res.status).toBe(400);
    expect(errorOf(res).fields).toEqual({ handover: "Choose pickup or delivery." });

    const past = await quoteFor(slugs.alpha, { from: day(-1), to: day(2), handover: "pickup" });
    expect(errorOf(past).fields).toEqual({ from: "Pick a pickup date from today on." });
  });

  test("checks a saved address against the delivery radius for the logged-in renter", async () => {
    const body = (addressId: string) => ({ from: day(5), to: day(8), handover: "delivery", addressId });
    const asRenter = (addressId: string) => quoteFor(slugs.alpha, body(addressId)).set("Authorization", `Bearer ${renterToken}`);

    expect((await asRenter(ids.nearAddress)).status).toBe(200);

    const far = await asRenter(ids.farAddress);
    expect([far.status, errorOf(far).code]).toEqual([422, "OUTSIDE_DELIVERY_RADIUS"]);

    const notTheirs = await asRenter(ids.strangerAddress);
    expect([notTheirs.status, errorOf(notTheirs).code]).toEqual([404, "NOT_FOUND"]);

    const anonymous = await quoteFor(slugs.alpha, body(ids.nearAddress));
    expect([anonymous.status, errorOf(anonymous).code]).toEqual([401, "UNAUTHENTICATED"]);

    const forged = await quoteFor(slugs.alpha, body(ids.nearAddress)).set("Authorization", "Bearer not-a-token");
    expect(forged.status).toBe(401);
  });
});

describe("rate limits on search and quote", () => {
  test("429 after 120 searches a minute from one IP", async () => {
    for (let i = 0; i < 120; i++) expect((await search({ q: "alpha" })).status).toBe(200);
    const over = await search({ q: "alpha" });
    expect([over.status, errorOf(over).code]).toEqual([429, "RATE_LIMITED"]);
    // Other item routes are not affected by the search limit.
    expect((await request(app).get(`/api/v1/items/${slugs.alpha}`)).status).toBe(200);
  });

  test("429 after 60 quotes a minute from one IP", async () => {
    const body = { from: day(5), to: day(8), handover: "pickup" };
    for (let i = 0; i < 60; i++) expect((await quoteFor(slugs.alpha, body)).status).toBe(200);
    expect((await quoteFor(slugs.alpha, body)).status).toBe(429);
  });
});
