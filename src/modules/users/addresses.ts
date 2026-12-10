/** Saved delivery addresses: GET/POST /me/addresses, DELETE /me/addresses/:id. Bookings copy one when requested. */
import { type Request, Router } from "express";
import { z } from "zod";
import { prisma } from "../../lib/db.ts";
import { HttpError } from "../../lib/http-error.ts";
import { isUuid, parseBody } from "../../lib/validate.ts";
import { authOf, requireAuth } from "../../middlewares/require-auth.ts";

/** Enough for home, work and a few friends; stops one account filling the table. */
export const MAX_ADDRESSES = 10;

const text = (label: string, max: number) =>
  z
    .string({ error: `Enter ${label}.` })
    .trim()
    .min(1, `Enter ${label}.`)
    .max(max, `Use ${max} characters or fewer.`);

export const addressSchema = z.object({
  label: text("a name for this address, like Home", 40),
  line1: text("the house and street", 120),
  line2: z.preprocess((value) => (value === "" ? undefined : value), z.string().trim().max(120, "Use 120 characters or fewer.").optional()),
  area: text("the area", 60),
  pincode: z.string({ error: "Enter the 6-digit pincode." }).trim().regex(/^[1-9]\d{5}$/, "Enter the 6-digit pincode."),
  lat: z.number({ error: "Pick the location on the map." }).min(-90).max(90),
  lng: z.number({ error: "Pick the location on the map." }).min(-180).max(180),
});

const addressSelect = { id: true, label: true, line1: true, line2: true, area: true, pincode: true, lat: true, lng: true, createdAt: true } as const;

type AddressRow = { id: string; label: string; line1: string; line2: string | null; area: string; pincode: string; lat: number; lng: number; createdAt: Date };

export const toAddress = (row: AddressRow) => ({ ...row, createdAt: row.createdAt.toISOString() });

const notFound = () => new HttpError(404, "NOT_FOUND", "Address not found.");

export const addressesRouter = Router();

addressesRouter.get("/me/addresses", ...requireAuth, async (req, res) => {
  const rows = await prisma.address.findMany({ where: { userId: authOf(req).userId }, orderBy: { createdAt: "asc" }, select: addressSelect });
  res.json({ data: rows.map(toAddress) });
});

addressesRouter.post("/me/addresses", ...requireAuth, async (req, res) => {
  const input = parseBody(addressSchema, req.body);
  const userId = authOf(req).userId;
  const created = await prisma.$transaction(async (tx) => {
    // Lock the user so two saves at once can't both slip under the cap.
    await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    if ((await tx.address.count({ where: { userId } })) >= MAX_ADDRESSES) {
      throw new HttpError(409, "TOO_MANY_ADDRESSES", `You can save up to ${MAX_ADDRESSES} addresses. Delete one first.`);
    }
    return tx.address.create({ data: { ...input, line2: input.line2 ?? null, userId }, select: addressSelect });
  });
  res.status(201).json(toAddress(created));
});

addressesRouter.delete("/me/addresses/:id", ...requireAuth, async (req: Request<{ id: string }>, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  // Bookings keep their own copy, so deleting never changes a past or open booking.
  const { count } = await prisma.address.deleteMany({ where: { id: req.params.id, userId: authOf(req).userId } });
  if (count === 0) throw notFound();
  res.status(204).end();
});
