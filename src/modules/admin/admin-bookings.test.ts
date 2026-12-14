/** GET /admin/bookings and GET /admin/bookings/:id: support's view of every booking. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { z } from "zod";
import { createApp } from "../../app.ts";
import { settleBackground } from "../../lib/background.ts";
import { prisma } from "../../lib/db.ts";
import { addDays, todayInKolkata } from "../../lib/dates.ts";
import { resetRateLimits } from "../../middlewares/rate-limit.ts";
import { issueRefreshToken, signAccessToken } from "../auth/tokens.ts";

const app = createApp();
const run = randomUUID().slice(0, 8);
const day = (n: number) => addDays(todayInKolkata(), n);
const api = (path: string) => `/api/v1${path}`;

const users: Record<"admin" | "owner" | "renter", { id: string; token: string }> = {
  admin: { id: "", token: "" },
  owner: { id: "", token: "" },
  renter: { id: "", token: "" },
};
let groupId = "";
let categoryId = "";
let itemId = "";
let requestedId = "";
let requestedCode = "";

const as = (who: keyof typeof users) => ({ Authorization: `Bearer ${users[who].token}` });
const errorOf = (res: request.Response) => z.object({ error: z.object({ code: z.string() }) }).parse(res.body).error;

const party = z.object({ id: z.uuid(), name: z.string().nullable(), email: z.string(), phone: z.string().nullable(), blocked: z.boolean() });
const row = z.object({
  id: z.uuid(),
  code: z.string(),
  status: z.string(),
  from: z.string(),
  to: z.string(),
  days: z.number(),
  totalPaise: z.number(),
  expiresAt: z.string().nullable(),
  item: z.object({ id: z.uuid(), title: z.string() }),
  renter: party,
  owner: party,
});
const listBody = z.object({ data: z.array(row), nextCursor: z.string().nullable() });
const detailBody = row.extend({
  prices: z.object({ rentPaise: z.number(), payoutPaise: z.number() }),
  events: z.array(z.object({ to: z.string(), at: z.string() })),
  payments: z.array(z.unknown()),
});

beforeAll(async () => {
  for (const who of Object.keys(users) as (keyof typeof users)[]) {
    const user = await prisma.user.create({
      data: { email: `test-adm-book-${who}-${run}@rentxplay.test`, name: `Test ${who}`, emailVerifiedAt: new Date(), role: who === "admin" ? "admin" : "user" },
    });
    const role = who === "admin" ? "admin" : "user";
    users[who] = { id: user.id, token: await signAccessToken(user.id, role, (await issueRefreshToken(user.id)).sessionId) };
  }
  groupId = (await prisma.categoryGroup.create({ data: { slug: `test-adm-book-group-${run}`, name: "Admin Booking Group", position: 96 } })).id;
  categoryId = (await prisma.category.create({ data: { groupId, slug: `test-adm-book-cat-${run}`, name: "Admin Booking Test", specSchema: [] } })).id;
  itemId = (
    await prisma.item.create({
      data: {
        ownerId: users.owner.id,
        categoryId,
        slug: `test-adm-book-item-${run}`,
        title: `Admin Booking Speaker ${run}`,
        description: "A speaker for admin booking tests.",
        condition: "good",
        price1dPaise: 100_000,
        price3dPaise: 80_000,
        price7dPaise: 60_000,
        depositPaise: 500_000,
        minDays: 1,
        maxDays: 14,
        area: "Maninagar",
        lat: 23.0,
        lng: 72.6,
        status: "live",
      },
    })
  ).id;

  // A request made through the public API, so it has a real code, prices and history.
  const created = await request(app)
    .post(api("/bookings"))
    .set(as("renter"))
    .send({ itemId, from: day(10), to: day(11), handover: "pickup" });
  expect(created.status).toBe(201);
  requestedId = z.object({ id: z.uuid(), code: z.string() }).parse(created.body).id;
  requestedCode = z.object({ code: z.string() }).parse(created.body).code;
});

beforeEach(() => {
  resetRateLimits();
});

afterAll(async () => {
  await settleBackground();
  const ids = Object.values(users).map((user) => user.id);
  await prisma.booking.deleteMany({ where: { OR: [{ renterId: { in: ids } }, { ownerId: { in: ids } }] } });
  await prisma.item.deleteMany({ where: { categoryId } });
  await prisma.category.deleteMany({ where: { id: categoryId } });
  await prisma.categoryGroup.deleteMany({ where: { id: groupId } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe("GET /admin/bookings", () => {
  test("only admins may list bookings", async () => {
    expect((await request(app).get(api("/admin/bookings"))).status).toBe(401);
    const res = await request(app).get(api("/admin/bookings")).set(as("renter"));
    expect(res.status).toBe(403);
  });

  test("finds a waiting request by its code, with both parties", async () => {
    const res = await request(app).get(api(`/admin/bookings?status=requested&q=${requestedCode}`)).set(as("admin"));
    expect(res.status).toBe(200);
    const body = listBody.parse(res.body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: requestedId,
      status: "requested",
      renter: { id: users.renter.id },
      owner: { id: users.owner.id },
      expiresAt: expect.any(String),
    });
  });

  test("finds bookings by a party's email and filters by status", async () => {
    const byEmail = listBody.parse((await request(app).get(api(`/admin/bookings?q=test-adm-book-renter-${run}`)).set(as("admin"))).body);
    expect(byEmail.data.map((b) => b.id)).toContain(requestedId);
    const completed = listBody.parse((await request(app).get(api(`/admin/bookings?status=completed&q=${requestedCode}`)).set(as("admin"))).body);
    expect(completed.data).toHaveLength(0);
  });

  test("rejects an unknown status", async () => {
    const res = await request(app).get(api("/admin/bookings?status=lost")).set(as("admin"));
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe("VALIDATION_FAILED");
  });
});

describe("GET /admin/bookings/:id", () => {
  test("shows prices and history to an admin", async () => {
    const res = await request(app).get(api(`/admin/bookings/${requestedId}`)).set(as("admin"));
    expect(res.status).toBe(200);
    const booking = detailBody.parse(res.body);
    expect(booking.code).toBe(requestedCode);
    expect(booking.events.at(-1)?.to).toBe("requested");
    expect(booking.prices.payoutPaise).toBeLessThan(booking.prices.rentPaise);
  });

  test("is 404 for an unknown id and 403 for non-admins", async () => {
    expect((await request(app).get(api(`/admin/bookings/${randomUUID()}`)).set(as("admin"))).status).toBe(404);
    expect((await request(app).get(api(`/admin/bookings/${requestedId}`)).set(as("owner"))).status).toBe(403);
  });
});
