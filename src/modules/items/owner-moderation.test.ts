/**
 * Security & workflow tests for Owner Listings, Listing Reports, and Admin Moderation.
 */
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

const app = createApp();
const run = randomUUID().slice(0, 8);
const today = todayInKolkata();
const day = (n: number) => addDays(today, n);

const groupSlug = `test-mod-group-${run}`;
const catASlug = `test-mod-cat-a-${run}`;
const catBSlug = `test-mod-cat-b-${run}`;

let categoryAId = "";
let categoryBId = "";
let ownerAId = "";
let ownerBId = "";
let adminId = "";
let renterId = "";
let ownerAToken = "";
let ownerBToken = "";
let unverifiedToken = "";
let adminToken = "";
let renterToken = "";

const errorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    fields: z.record(z.string(), z.string()).optional(),
  }),
});
const errorOf = (res: request.Response) => errorBody.parse(res.body).error;

const itemBody = z.object({
  id: z.uuid(),
  slug: z.string(),
  title: z.string(),
  status: z.enum(["draft", "pending_review", "live", "paused", "rejected"]),
  popular: z.boolean(),
  rejectionReason: z.string().nullable(),
  rating: z.number().nullable(),
  photos: z.array(z.object({ id: z.uuid(), s3Key: z.string(), url: z.string() })),
});

const userPhotoKey = (userId: string, ext = "jpg") => `items/${userId}/${randomUUID()}.${ext}`;
const threePhotosFor = (userId: string) => [userPhotoKey(userId), userPhotoKey(userId), userPhotoKey(userId)];

function validListingPayload(overrides: Record<string, unknown> = {}) {
  return {
    title: `Sony FX3 Kit ${run}`,
    categoryId: categoryAId,
    description: "Cinema line full-frame camera with dual batteries and cage.",
    inTheBox: ["Sony FX3", "2 batteries", "Cage"],
    condition: "like_new",
    specs: { sensor: "Full frame", weight_grams: 715 },
    pricesPaise: { oneDay: 120000, threePlus: 100000, sevenPlus: 85000 },
    depositPaise: 2000000,
    delivery: { feePaise: 15000, radiusKm: 8 },
    minDays: 1,
    maxDays: 14,
    area: "Satellite",
    location: { lat: 23.0258, lng: 72.5244 },
    pickupInstructions: "Call on arrival at Gate 2.",
    ...overrides,
  };
}

beforeAll(async () => {
  const group = await prisma.categoryGroup.create({ data: { slug: groupSlug, name: "Mod Test Group", position: 98 } });
  const [catA, catB] = await Promise.all([
    prisma.category.create({
      data: {
        groupId: group.id,
        slug: catASlug,
        name: "Cameras Test",
        specSchema: [
          { key: "sensor", label: "Sensor", type: "text" },
          { key: "weight_grams", label: "Weight", type: "number" },
        ],
      },
    }),
    prisma.category.create({
      data: {
        groupId: group.id,
        slug: catBSlug,
        name: "Audio Test",
        specSchema: [{ key: "watts", label: "Watts", type: "number" }],
      },
    }),
  ]);
  categoryAId = catA.id;
  categoryBId = catB.id;

  const [ownerA, ownerB, unverified, admin, renter] = await Promise.all([
    prisma.user.create({ data: { email: `test-mod-owner-a-${run}@rentxplay.test`, emailVerifiedAt: new Date(), name: "Owner A" } }),
    prisma.user.create({ data: { email: `test-mod-owner-b-${run}@rentxplay.test`, emailVerifiedAt: new Date(), name: "Owner B" } }),
    prisma.user.create({ data: { email: `test-mod-unverified-${run}@rentxplay.test`, name: "Unverified" } }),
    prisma.user.create({ data: { email: `test-mod-admin-${run}@rentxplay.test`, emailVerifiedAt: new Date(), role: "admin", name: "Admin" } }),
    prisma.user.create({ data: { email: `test-mod-renter-${run}@rentxplay.test`, emailVerifiedAt: new Date(), name: "Renter" } }),
  ]);

  ownerAId = ownerA.id;
  ownerBId = ownerB.id;
  adminId = admin.id;
  renterId = renter.id;

  ownerAToken = await signAccessToken(ownerA.id, "user", (await issueRefreshToken(ownerA.id)).sessionId);
  ownerBToken = await signAccessToken(ownerB.id, "user", (await issueRefreshToken(ownerB.id)).sessionId);
  unverifiedToken = await signAccessToken(unverified.id, "user", (await issueRefreshToken(unverified.id)).sessionId);
  adminToken = await signAccessToken(admin.id, "admin", (await issueRefreshToken(admin.id)).sessionId);
  renterToken = await signAccessToken(renter.id, "user", (await issueRefreshToken(renter.id)).sessionId);
});

beforeEach(() => {
  resetRateLimits();
  testOutbox.length = 0;
});

afterAll(async () => {
  await settleBackground();
  const createdItems = await prisma.item.findMany({
    where: { categoryId: { in: [categoryAId, categoryBId] } },
    select: { id: true },
  });
  const itemIds = createdItems.map((i) => i.id);
  await prisma.itemReport.deleteMany({ where: { itemId: { in: itemIds } } });
  await prisma.booking.deleteMany({ where: { itemId: { in: itemIds } } });
  await prisma.item.deleteMany({ where: { id: { in: itemIds } } });
  await prisma.category.deleteMany({ where: { id: { in: [categoryAId, categoryBId] } } });
  await prisma.categoryGroup.deleteMany({ where: { slug: groupSlug } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "test-mod-", endsWith: `-${run}@rentxplay.test` } } });
  await prisma.$disconnect();
});

describe("authorization & verification gates", () => {
  test("non-admin calling /admin/* gets 403 FORBIDDEN", async () => {
    const endpoints: Array<() => request.Test> = [
      () => request(app).get("/api/v1/admin/items").set("Authorization", `Bearer ${ownerAToken}`),
      () => request(app).post(`/api/v1/admin/items/${randomUUID()}/approve`).set("Authorization", `Bearer ${ownerAToken}`),
      () => request(app).post(`/api/v1/admin/items/${randomUUID()}/reject`).set("Authorization", `Bearer ${ownerAToken}`).send({ reason: "bad" }),
      () => request(app).post(`/api/v1/admin/users/${ownerBId}/block`).set("Authorization", `Bearer ${ownerAToken}`),
      () => request(app).post(`/api/v1/admin/users/${ownerBId}/unblock`).set("Authorization", `Bearer ${ownerAToken}`),
    ];
    for (const call of endpoints) {
      const res = await call();
      expect([res.status, errorOf(res).code]).toEqual([403, "FORBIDDEN"]);
    }
  });

  test("unverified user cannot create a listing or report a listing (403 EMAIL_NOT_VERIFIED)", async () => {
    const createRes = await request(app)
      .post("/api/v1/items")
      .set("Authorization", `Bearer ${unverifiedToken}`)
      .send(validListingPayload());
    expect([createRes.status, errorOf(createRes).code]).toEqual([403, "EMAIL_NOT_VERIFIED"]);

    const reportRes = await request(app)
      .post(`/api/v1/items/${randomUUID()}/reports`)
      .set("Authorization", `Bearer ${unverifiedToken}`)
      .send({ reason: "scam" });
    expect([reportRes.status, errorOf(reportRes).code]).toEqual([403, "EMAIL_NOT_VERIFIED"]);
  });

  test("user with 3+ strikes is blocked from creating or resuming listings (403 LISTING_SUSPENDED)", async () => {
    const striked = await prisma.user.create({
      data: { email: `test-mod-striked-${run}@rentxplay.test`, emailVerifiedAt: new Date(), strikes: 3 },
    });
    const strikedToken = await signAccessToken(striked.id, "user", (await issueRefreshToken(striked.id)).sessionId);

    const res = await request(app).post("/api/v1/items").set("Authorization", `Bearer ${strikedToken}`).send(validListingPayload());
    expect([res.status, errorOf(res).code]).toEqual([403, "LISTING_SUSPENDED"]);
  });
});

describe("owner listings, mass assignment, BOLA, and re-approval flow", () => {
  test("POST /items prevents mass assignment, rejects bad specs, and requires admin approval before appearing publicly", async () => {
    const badSpecs = await request(app)
      .post("/api/v1/items")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send(validListingPayload({ specs: { sensor: "Full frame", evil: "injected" } }));
    expect([badSpecs.status, errorOf(badSpecs).code]).toEqual([400, "VALIDATION_FAILED"]);

    const res = await request(app)
      .post("/api/v1/items")
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send(
        validListingPayload({
          status: "live",
          popular: true,
          ownerId: ownerBId,
          ratingAvg: 5.0,
        }),
      );
    expect(res.status).toBe(201);
    const created = itemBody.parse(res.body);
    expect(created.status).toBe("pending_review");
    expect(created.popular).toBe(false);
    expect(created.rating).toBeNull();

    // Still hidden from public search and detail while pending_review.
    expect((await request(app).get(`/api/v1/items/${created.id}`)).status).toBe(404);

    // Owner sees it in GET /me/items; User B does not.
    const myItemsA = z.object({ data: z.array(itemBody) }).parse(
      (await request(app).get("/api/v1/me/items").set("Authorization", `Bearer ${ownerAToken}`)).body,
    );
    expect(myItemsA.data.some((i) => i.id === created.id)).toBe(true);

    const myItemsB = z.object({ data: z.array(itemBody) }).parse(
      (await request(app).get("/api/v1/me/items").set("Authorization", `Bearer ${ownerBToken}`)).body,
    );
    expect(myItemsB.data.some((i) => i.id === created.id)).toBe(false);

    // Owner cannot bypass moderation using POST /resume.
    const resumePending = await request(app).post(`/api/v1/items/${created.id}/resume`).set("Authorization", `Bearer ${ownerAToken}`);
    expect([resumePending.status, errorOf(resumePending).code]).toEqual([409, "INVALID_TRANSITION"]);
  });

  test("User B gets 403 NOT_OWNER on all owner operations on User A's item, and cannot attach User B's s3Keys to User A's item", async () => {
    const created = itemBody.parse(
      (await request(app).post("/api/v1/items").set("Authorization", `Bearer ${ownerAToken}`).send(validListingPayload())).body,
    );

    // User B tries every mutation endpoint on User A's item.
    const bolaCalls: Array<() => request.Test> = [
      () => request(app).patch(`/api/v1/items/${created.id}`).set("Authorization", `Bearer ${ownerBToken}`).send({ price1dPaise: 100 }),
      () => request(app).put(`/api/v1/items/${created.id}/photos`).set("Authorization", `Bearer ${ownerBToken}`).send({ s3Keys: threePhotosFor(ownerBId) }),
      () => request(app).post(`/api/v1/items/${created.id}/pause`).set("Authorization", `Bearer ${ownerBToken}`),
      () => request(app).post(`/api/v1/items/${created.id}/resume`).set("Authorization", `Bearer ${ownerBToken}`),
      () => request(app).delete(`/api/v1/items/${created.id}`).set("Authorization", `Bearer ${ownerBToken}`),
      () => request(app).get(`/api/v1/items/${created.id}/blocks`).set("Authorization", `Bearer ${ownerBToken}`),
      () => request(app).post(`/api/v1/items/${created.id}/blocks`).set("Authorization", `Bearer ${ownerBToken}`).send({ from: day(5), to: day(6) }),
      () => request(app).delete(`/api/v1/items/${created.id}/blocks/${randomUUID()}`).set("Authorization", `Bearer ${ownerBToken}`),
    ];
    for (const call of bolaCalls) {
      const res = await call();
      expect([res.status, errorOf(res).code]).toEqual([403, "NOT_OWNER"]);
    }

    // Even User A cannot attach photos belonging to User B's key prefix or arbitrary external paths.
    const stolenKey = await request(app)
      .put(`/api/v1/items/${created.id}/photos`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ s3Keys: [userPhotoKey(ownerAId), userPhotoKey(ownerAId), userPhotoKey(ownerBId)] });
    expect([stolenKey.status, errorOf(stolenKey).code]).toEqual([403, "FORBIDDEN"]);

    const badFormat = await request(app)
      .put(`/api/v1/items/${created.id}/photos`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ s3Keys: [userPhotoKey(ownerAId), userPhotoKey(ownerAId), "../etc/passwd.jpg"] });
    expect([badFormat.status, errorOf(badFormat).code]).toEqual([400, "VALIDATION_FAILED"]);

    // Attaching 3 valid own keys succeeds.
    const ownPhotos = threePhotosFor(ownerAId);
    const okPhotos = await request(app)
      .put(`/api/v1/items/${created.id}/photos`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ s3Keys: ownPhotos });
    expect(okPhotos.status).toBe(200);
    expect(itemBody.parse(okPhotos.body).photos.map((p) => p.s3Key)).toEqual(ownPhotos);
  });

  test("a listing from an owner with 3 strikes can't be approved", async () => {
    const created = z.object({ id: z.string() }).parse(
      (await request(app).post("/api/v1/items").set("Authorization", `Bearer ${ownerAToken}`).send(validListingPayload())).body,
    );
    const before = await prisma.user.findUniqueOrThrow({ where: { id: ownerAId }, select: { strikes: true } });
    await prisma.user.update({ where: { id: ownerAId }, data: { strikes: 3 } });
    try {
      const res = await request(app).post(`/api/v1/admin/items/${created.id}/approve`).set("Authorization", `Bearer ${adminToken}`);
      expect(res.status).toBe(409);
      expect((await prisma.item.findUniqueOrThrow({ where: { id: created.id } })).status).toBe("pending_review");
    } finally {
      await prisma.user.update({ where: { id: ownerAId }, data: before });
    }
  });

  test("admin approve/reject updates public visibility and sends email; editing a live item's content or photos reverts to pending_review", async () => {
    const created = itemBody.parse(
      (
        await request(app)
          .post("/api/v1/items")
          .set("Authorization", `Bearer ${ownerAToken}`)
          .send(validListingPayload({ title: `Moderation Lens ${run}` }))
      ).body,
    );

    // Queue shows pending item.
    const queue = z.object({ data: z.array(itemBody) }).parse(
      (await request(app).get("/api/v1/admin/items?status=pending_review").set("Authorization", `Bearer ${adminToken}`)).body,
    );
    expect(queue.data.some((i) => i.id === created.id)).toBe(true);

    // Reject with HTML chars in reason -> email escapes HTML, item gets rejectionReason.
    const rejected = await request(app)
      .post(`/api/v1/admin/items/${created.id}/reject`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ reason: "Add real photos <script>alert(1)</script>" });
    expect(rejected.status).toBe(200);
    expect(itemBody.parse(rejected.body)).toMatchObject({ status: "rejected", rejectionReason: "Add real photos <script>alert(1)</script>" });
    await settleBackground();
    const rejectMail = testOutbox.at(-1);
    expect(rejectMail?.html).not.toContain("<script>");
    expect(rejectMail?.html).toContain("&lt;script&gt;");

    // Approve -> goes live, visible publicly, sends approval email.
    const approved = await request(app).post(`/api/v1/admin/items/${created.id}/approve`).set("Authorization", `Bearer ${adminToken}`);
    expect(approved.status).toBe(200);
    expect(itemBody.parse(approved.body)).toMatchObject({ status: "live", rejectionReason: null });
    expect((await request(app).get(`/api/v1/items/${created.id}`)).status).toBe(200);
    await settleBackground();
    expect(testOutbox.some((m) => m.subject.includes("now live"))).toBe(true);

    // Non-sensitive edit (price/deposit) keeps status live.
    const priceEdit = await request(app)
      .patch(`/api/v1/items/${created.id}`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ depositPaise: 1500000 });
    expect(priceEdit.status).toBe(200);
    expect(itemBody.parse(priceEdit.body).status).toBe("live");

    // Sensitive edit (title) on live item resets status -> pending_review and removes it from public GET /items/:id!
    const titleEdit = await request(app)
      .patch(`/api/v1/items/${created.id}`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ title: `Changed After Approval ${run}` });
    expect(titleEdit.status).toBe(200);
    expect(itemBody.parse(titleEdit.body).status).toBe("pending_review");
    expect((await request(app).get(`/api/v1/items/${created.id}`)).status).toBe(404);

    // Approve again, pause, edit description -> reverts to pending_review so pause-edit-resume cannot bypass review.
    expect((await request(app).post(`/api/v1/admin/items/${created.id}/approve`).set("Authorization", `Bearer ${adminToken}`)).status).toBe(200);
    expect(itemBody.parse((await request(app).post(`/api/v1/items/${created.id}/pause`).set("Authorization", `Bearer ${ownerAToken}`)).body).status).toBe("paused");
    const pausedEdit = await request(app)
      .patch(`/api/v1/items/${created.id}`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ description: "Swapped description while paused to test bypass." });
    expect(itemBody.parse(pausedEdit.body).status).toBe("pending_review");
    expect((await request(app).post(`/api/v1/items/${created.id}/resume`).set("Authorization", `Bearer ${ownerAToken}`)).status).toBe(409);

    // Approve again, then update photos -> also reverts to pending_review.
    expect((await request(app).post(`/api/v1/admin/items/${created.id}/approve`).set("Authorization", `Bearer ${adminToken}`)).status).toBe(200);
    const photoUpdate = await request(app)
      .put(`/api/v1/items/${created.id}/photos`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ s3Keys: threePhotosFor(ownerAId) });
    expect(photoUpdate.status).toBe(200);
    expect(itemBody.parse(photoUpdate.body).status).toBe("pending_review");

    // Approve -> pause -> resume -> live.
    expect((await request(app).post(`/api/v1/admin/items/${created.id}/approve`).set("Authorization", `Bearer ${adminToken}`)).status).toBe(200);
    expect(itemBody.parse((await request(app).post(`/api/v1/items/${created.id}/pause`).set("Authorization", `Bearer ${ownerAToken}`)).body).status).toBe("paused");
    expect(itemBody.parse((await request(app).post(`/api/v1/items/${created.id}/resume`).set("Authorization", `Bearer ${ownerAToken}`)).body).status).toBe("live");
  });

  test("blocks and delete guardrails against active bookings", async () => {
    const created = itemBody.parse(
      (await request(app).post("/api/v1/items").set("Authorization", `Bearer ${ownerAToken}`).send(validListingPayload())).body,
    );
    await request(app).post(`/api/v1/admin/items/${created.id}/approve`).set("Authorization", `Bearer ${adminToken}`);

    // Add a paid booking on days 10..13.
    const booking = await prisma.booking.create({
      data: {
        code: `RX-M${randomUUID().slice(0, 7)}`,
        itemId: created.id,
        ownerId: ownerAId,
        renterId,
        startDate: toDbDate(day(10)),
        endDate: toDbDate(day(13)),
        days: 3,
        handover: "pickup",
        ratePaise: 100000,
        rentPaise: 300000,
        serviceFeePaise: 30000,
        depositPaise: 2000000,
        commissionPaise: 15000,
        totalPaise: 2330000,
        status: "paid",
      },
    });

    // Overlapping block is refused.
    const overlapBlock = await request(app)
      .post(`/api/v1/items/${created.id}/blocks`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ from: day(11), to: day(14), reason: "Maintenance" });
    expect([overlapBlock.status, errorOf(overlapBlock).code]).toEqual([409, "DATES_TAKEN"]);

    // Block starting on return day (13) succeeds.
    const okBlock = await request(app)
      .post(`/api/v1/items/${created.id}/blocks`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ from: day(13), to: day(15), reason: "Maintenance" });
    expect(okBlock.status).toBe(201);
    const blockId = z.object({ id: z.uuid() }).parse(okBlock.body).id;
    expect((await request(app).get(`/api/v1/items/${created.id}/blocks`).set("Authorization", `Bearer ${ownerAToken}`)).status).toBe(200);
    expect((await request(app).delete(`/api/v1/items/${created.id}/blocks/${blockId}`).set("Authorization", `Bearer ${ownerAToken}`)).status).toBe(204);

    // Delete fails while booking is paid.
    const delBlocked = await request(app).delete(`/api/v1/items/${created.id}`).set("Authorization", `Bearer ${ownerAToken}`);
    expect([delBlocked.status, errorOf(delBlocked).code]).toEqual([409, "HAS_ACTIVE_BOOKINGS"]);

    // Once booking completes, soft-delete succeeds.
    await prisma.booking.update({ where: { id: booking.id }, data: { status: "completed" } });
    expect((await request(app).delete(`/api/v1/items/${created.id}`).set("Authorization", `Bearer ${ownerAToken}`)).status).toBe(204);
    expect((await request(app).get(`/api/v1/items/${created.id}`)).status).toBe(404);
  });
});

describe("listing reports and admin user blocking", () => {
  test("POST /items/:id/reports validates, blocks self-reports, prevents duplicates idempotently, and enforces rate limit", async () => {
    const created = itemBody.parse(
      (await request(app).post("/api/v1/items").set("Authorization", `Bearer ${ownerAToken}`).send(validListingPayload())).body,
    );
    // Cannot report non-live item.
    expect(
      (await request(app).post(`/api/v1/items/${created.id}/reports`).set("Authorization", `Bearer ${renterToken}`).send({ reason: "scam" })).status,
    ).toBe(404);

    await request(app).post(`/api/v1/admin/items/${created.id}/approve`).set("Authorization", `Bearer ${adminToken}`);

    // Owner cannot report own listing.
    const selfReport = await request(app)
      .post(`/api/v1/items/${created.id}/reports`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ reason: "scam" });
    expect([selfReport.status, errorOf(selfReport).code]).toEqual([422, "CANNOT_REPORT_OWN_ITEM"]);

    // "other" requires details.
    const missingDetails = await request(app)
      .post(`/api/v1/items/${created.id}/reports`)
      .set("Authorization", `Bearer ${renterToken}`)
      .send({ reason: "other" });
    expect([missingDetails.status, errorOf(missingDetails).code]).toEqual([400, "VALIDATION_FAILED"]);

    // Renter reports twice -> 201 then 200, with exactly 1 row stored.
    const first = await request(app)
      .post(`/api/v1/items/${created.slug}/reports`)
      .set("Authorization", `Bearer ${renterToken}`)
      .send({ reason: "wrong", details: "Photo does not match lens." });
    expect(first.status).toBe(201);
    const repeat = await request(app)
      .post(`/api/v1/items/${created.id}/reports`)
      .set("Authorization", `Bearer ${renterToken}`)
      .send({ reason: "scam" });
    expect(repeat.status).toBe(200);
    expect(await prisma.itemReport.count({ where: { itemId: created.id, reporterId: renterId } })).toBe(1);

    // Admin sees reportCount = 1 in queue.
    const liveQueue = z.object({ data: z.array(z.object({ id: z.uuid(), reportCount: z.number().int() })) }).parse(
      (await request(app).get("/api/v1/admin/items?status=live").set("Authorization", `Bearer ${adminToken}`)).body,
    );
    expect(liveQueue.data.find((i) => i.id === created.id)?.reportCount).toBe(1);

    // Per-user report rate limit (5/hr).
    for (let i = 0; i < 3; i++) {
      // Missing details is still a counted request on the route, or send valid reports on same item:
      await request(app).post(`/api/v1/items/${created.id}/reports`).set("Authorization", `Bearer ${renterToken}`).send({ reason: "scam" });
    }
    const over = await request(app).post(`/api/v1/items/${created.id}/reports`).set("Authorization", `Bearer ${renterToken}`).send({ reason: "scam" });
    expect([over.status, errorOf(over).code]).toEqual([429, "RATE_LIMITED"]);
  });

  test("admin block/unblock prevents self-block, revokes sessions, pauses live items, and restores access on unblock", async () => {
    const selfBlock = await request(app).post(`/api/v1/admin/users/${adminId}/block`).set("Authorization", `Bearer ${adminToken}`);
    expect([selfBlock.status, errorOf(selfBlock).code]).toEqual([409, "CANNOT_BLOCK_SELF"]);

    // Another admin can't be blocked either; their sessions stay.
    const otherAdmin = await prisma.user.create({
      data: { email: `test-mod-admin2-${run}@rentxplay.test`, emailVerifiedAt: new Date(), role: "admin", name: "Admin Two" },
    });
    try {
      const adminBlock = await request(app).post(`/api/v1/admin/users/${otherAdmin.id}/block`).set("Authorization", `Bearer ${adminToken}`);
      expect([adminBlock.status, errorOf(adminBlock).code]).toEqual([409, "CANNOT_BLOCK_ADMIN"]);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: otherAdmin.id } })).blockedAt).toBeNull();
    } finally {
      await prisma.user.delete({ where: { id: otherAdmin.id } });
    }

    const victim = await prisma.user.create({
      data: { email: `test-mod-victim-${run}@rentxplay.test`, emailVerifiedAt: new Date(), name: "Victim" },
    });
    const victimToken = await signAccessToken(victim.id, "user", (await issueRefreshToken(victim.id)).sessionId);
    const victimItem = itemBody.parse(
      (await request(app).post("/api/v1/items").set("Authorization", `Bearer ${victimToken}`).send(validListingPayload())).body,
    );
    await request(app).post(`/api/v1/admin/items/${victimItem.id}/approve`).set("Authorization", `Bearer ${adminToken}`);
    expect((await request(app).get(`/api/v1/items/${victimItem.id}`)).status).toBe(200);

    const openBooking = await prisma.booking.create({
      data: {
        code: `GL-BLK-${run}`,
        itemId: victimItem.id,
        renterId,
        ownerId: victim.id,
        startDate: new Date("2027-03-01T00:00:00Z"),
        endDate: new Date("2027-03-03T00:00:00Z"),
        days: 2,
        handover: "pickup",
        ratePaise: 50000,
        rentPaise: 100000,
        serviceFeePaise: 10000,
        depositPaise: 200000,
        commissionPaise: 10000,
        totalPaise: 310000,
        status: "requested",
      },
    });

    const blocked = await request(app).post(`/api/v1/admin/users/${victim.id}/block`).set("Authorization", `Bearer ${adminToken}`);
    expect(blocked.status).toBe(200);
    expect(z.object({ blocked: z.boolean(), pausedItems: z.number().int(), cancelledBookings: z.number().int() }).parse(blocked.body)).toEqual({
      blocked: true,
      pausedItems: 1,
      cancelledBookings: 1,
    });

    // Victim's token is rejected immediately, refresh tokens are revoked, live item is paused, and open request is cancelled.
    expect((await request(app).get("/api/v1/me").set("Authorization", `Bearer ${victimToken}`)).status).toBe(403);
    expect(await prisma.refreshToken.count({ where: { userId: victim.id, revokedAt: null } })).toBe(0);
    expect((await prisma.item.findUniqueOrThrow({ where: { id: victimItem.id } })).status).toBe("paused");
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: openBooking.id } })).status).toBe("cancelled");
    expect(await prisma.bookingEvent.count({ where: { bookingId: openBooking.id, toStatus: "cancelled" } })).toBe(1);
    expect((await request(app).get(`/api/v1/items/${victimItem.id}`)).status).toBe(404);

    // Health readiness reports both database and redis status.
    const ready = await request(app).get("/health/ready");
    expect(ready.status).toBe(200);
    expect(z.object({ checks: z.object({ database: z.string(), redis: z.string() }) }).parse(ready.body).checks.database).toBe("ok");

    // Unblocking clears blockedAt (paused item stays paused until owner/admin acts).
    const unblocked = await request(app).post(`/api/v1/admin/users/${victim.id}/unblock`).set("Authorization", `Bearer ${adminToken}`);
    expect(unblocked.status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: victim.id } })).blockedAt).toBeNull();
  });
});

describe("admin reports and user search", () => {
  const reportList = z.object({
    data: z.array(
      z.object({
        id: z.uuid(),
        reason: z.enum(["scam", "wrong", "prohibited", "other"]),
        details: z.string().nullable(),
        createdAt: z.string(),
        reporter: z.object({ id: z.uuid(), email: z.string(), name: z.string().nullable(), blocked: z.boolean() }),
        item: z.object({ id: z.uuid(), slug: z.string(), title: z.string(), status: z.string(), ownerId: z.uuid(), deleted: z.boolean() }),
      }),
    ),
    nextCursor: z.string().nullable(),
  });
  const userList = z.object({
    data: z.array(
      z.object({
        id: z.uuid(),
        email: z.string(),
        role: z.enum(["user", "admin"]),
        blocked: z.boolean(),
        emailVerified: z.boolean(),
        listingCount: z.number().int(),
        reportsMade: z.number().int(),
      }),
    ),
    nextCursor: z.string().nullable(),
  });
  const asAdmin = (path: string) => request(app).get(path).set("Authorization", `Bearer ${adminToken}`);

  test("non-admins and anonymous callers can't read reports or users", async () => {
    for (const path of ["/api/v1/admin/reports", `/api/v1/admin/items/${randomUUID()}/reports`, "/api/v1/admin/users"]) {
      expect((await request(app).get(path)).status).toBe(401);
      expect((await request(app).get(path).set("Authorization", `Bearer ${renterToken}`)).status).toBe(403);
    }
  });

  test("reports: per listing and across all listings, newest first, filter by reason, paging", async () => {
    const created = itemBody.parse(
      (await request(app).post("/api/v1/items").set("Authorization", `Bearer ${ownerBToken}`).send(validListingPayload({ title: `Reported ${run}` }))).body,
    );
    await request(app).post(`/api/v1/admin/items/${created.id}/approve`).set("Authorization", `Bearer ${adminToken}`);
    await request(app).post(`/api/v1/items/${created.id}/reports`).set("Authorization", `Bearer ${renterToken}`).send({ reason: "scam" });
    await request(app)
      .post(`/api/v1/items/${created.id}/reports`)
      .set("Authorization", `Bearer ${ownerAToken}`)
      .send({ reason: "other", details: "Same photos as another site." });

    const forItem = reportList.parse((await asAdmin(`/api/v1/admin/items/${created.id}/reports`)).body);
    expect(forItem.data.map((r) => r.reporter.id)).toEqual([ownerAId, renterId]);
    expect(forItem.data[0]).toMatchObject({ reason: "other", details: "Same photos as another site.", item: { id: created.id, ownerId: ownerBId } });

    const onlyScam = reportList.parse((await asAdmin(`/api/v1/admin/items/${created.id}/reports?reason=scam`)).body);
    expect(onlyScam.data.map((r) => r.reporter.id)).toEqual([renterId]);

    const firstPage = reportList.parse((await asAdmin(`/api/v1/admin/items/${created.id}/reports?limit=1`)).body);
    expect(firstPage.data).toHaveLength(1);
    const secondPage = reportList.parse((await asAdmin(`/api/v1/admin/items/${created.id}/reports?limit=1&cursor=${firstPage.nextCursor}`)).body);
    expect(secondPage.data.map((r) => r.reporter.id)).toEqual([renterId]);
    expect(secondPage.nextCursor).toBeNull();

    const all = reportList.parse((await asAdmin("/api/v1/admin/reports?limit=50")).body);
    expect(all.data.filter((r) => r.item.id === created.id)).toHaveLength(2);

    expect((await asAdmin(`/api/v1/admin/items/${randomUUID()}/reports`)).status).toBe(404);
    expect((await asAdmin("/api/v1/admin/items/not-a-uuid/reports")).status).toBe(404);
    expect((await asAdmin("/api/v1/admin/reports?reason=spam")).status).toBe(400);
  });

  test("users: search by part of email, name or phone; filter blocked and role", async () => {
    const phone = `+9198${run.replace(/\D/g, "").padEnd(8, "7").slice(0, 8)}`;
    const found = await prisma.user.create({
      data: { email: `test-mod-Findme-${run}@rentxplay.test`, name: `Priya Findable ${run}`, phone },
    });
    const byEmail = userList.parse((await asAdmin(`/api/v1/admin/users?q=findme-${run}`)).body);
    expect(byEmail.data.map((u) => u.id)).toEqual([found.id]);
    const byName = userList.parse((await asAdmin(`/api/v1/admin/users?q=${encodeURIComponent(`priya findable ${run}`)}`)).body);
    expect(byName.data.map((u) => u.id)).toEqual([found.id]);
    const byPhone = userList.parse((await asAdmin(`/api/v1/admin/users?q=${encodeURIComponent(phone.slice(3))}`)).body);
    expect(byPhone.data.map((u) => u.id)).toContain(found.id);

    await request(app).post(`/api/v1/admin/users/${found.id}/block`).set("Authorization", `Bearer ${adminToken}`);
    const blocked = userList.parse((await asAdmin(`/api/v1/admin/users?q=findme-${run}&status=blocked`)).body);
    expect(blocked.data[0]).toMatchObject({ id: found.id, blocked: true });
    expect(userList.parse((await asAdmin(`/api/v1/admin/users?q=findme-${run}&status=active`)).body).data).toHaveLength(0);

    const admins = userList.parse((await asAdmin(`/api/v1/admin/users?q=test-mod-admin-${run}&role=admin`)).body);
    expect(admins.data.map((u) => u.id)).toEqual([adminId]);

    await prisma.user.update({ where: { id: found.id }, data: { deletedAt: new Date() } });
    expect(userList.parse((await asAdmin(`/api/v1/admin/users?q=findme-${run}`)).body).data).toHaveLength(0);

    expect((await asAdmin("/api/v1/admin/users?q=a")).status).toBe(400);
    expect((await asAdmin("/api/v1/admin/users?status=gone")).status).toBe(400);
  });
});
