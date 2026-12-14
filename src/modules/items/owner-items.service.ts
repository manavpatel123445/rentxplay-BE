import { randomBytes } from "node:crypto";
import { z } from "zod";
import { Prisma } from "../../generated/prisma/client.ts";
import type { BookingStatus, ItemStatus } from "../../generated/prisma/enums.ts";
import { prisma } from "../../lib/db.ts";
import { fromDbDate, toDbDate } from "../../lib/dates.ts";
import { HttpError } from "../../lib/http-error.ts";
import { orderByKeys, pageOf, type SortKey, whereAfter } from "../../lib/pagination.ts";
import { isUuid } from "../../lib/validate.ts";
import { isOwnedItemPhotoKey, isValidItemPhotoKey } from "../uploads/uploads.service.ts";
import type {
  CreateItemBlockInput,
  CreateItemInput,
  MeItemsQuery,
  ReportItemInput,
  SetItemPhotosInput,
  UpdateItemInput,
} from "./items.schemas.ts";
import { ACTIVE_BOOKING, byIdOrSlug, itemNotFound, mediaUrl, pricesOf, ratingOf, visible } from "./items.service.ts";

export const STRIKE_LIMIT = 3;
const OPEN_BOOKING: BookingStatus[] = ["requested", "approved", "paid", "picked_up"];
const REAPPROVAL_FROM: ReadonlySet<ItemStatus> = new Set(["live", "paused", "rejected"]);

const notOwner = () => new HttpError(403, "NOT_OWNER", "You can only manage your own listings.");
const suspended = () => new HttpError(403, "LISTING_SUSPENDED", "Your account has 3 strikes, so listings are suspended.");

export const listingBaseSelect = {
  id: true,
  ownerId: true,
  categoryId: true,
  slug: true,
  title: true,
  description: true,
  inTheBox: true,
  condition: true,
  specs: true,
  price1dPaise: true,
  price3dPaise: true,
  price7dPaise: true,
  depositPaise: true,
  deliveryFeePaise: true,
  deliveryRadiusKm: true,
  minDays: true,
  maxDays: true,
  area: true,
  lat: true,
  lng: true,
  pickupInstructions: true,
  status: true,
  rejectionReason: true,
  ratingAvg: true,
  ratingCount: true,
  popular: true,
  createdAt: true,
  updatedAt: true,
  category: { select: { id: true, slug: true, name: true } },
  photos: { select: { id: true, s3Key: true, width: true, height: true }, orderBy: { position: "asc" } },
} satisfies Prisma.ItemSelect;

const ownerItemSelect = listingBaseSelect;

export type ListingBaseRow = Prisma.ItemGetPayload<{ select: typeof listingBaseSelect }>;
type OwnerItemRow = ListingBaseRow;

export function toListingBase(item: ListingBaseRow) {
  const cover = item.photos[0];
  return {
    id: item.id,
    slug: item.slug,
    title: item.title,
    description: item.description,
    inTheBox: item.inTheBox,
    condition: item.condition,
    specs: item.specs,
    category: item.category,
    coverPhotoUrl: cover ? mediaUrl(cover.s3Key) : null,
    photos: item.photos.map((photo) => ({
      id: photo.id,
      s3Key: photo.s3Key,
      url: mediaUrl(photo.s3Key),
      width: photo.width,
      height: photo.height,
    })),
    pricesPaise: pricesOf(item),
    depositPaise: item.depositPaise,
    deliveryFeePaise: item.deliveryFeePaise,
    deliveryRadiusKm: item.deliveryRadiusKm,
    minDays: item.minDays,
    maxDays: item.maxDays,
    area: item.area,
    location: { lat: item.lat, lng: item.lng },
    pickupInstructions: item.pickupInstructions,
    status: item.status,
    rejectionReason: item.rejectionReason,
    rating: ratingOf(item.ratingAvg),
    reviewCount: item.ratingCount,
    popular: item.popular,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  };
}

export const toOwnerItem = toListingBase;

// ── Category & spec validation ─────────────────────────────────────────────

const specFieldDef = z.object({
  key: z.string(),
  label: z.string().optional(),
  type: z.enum(["text", "number", "boolean"]).optional(),
});
const specSchemaDef = z.array(specFieldDef);

async function requireActiveCategory(categoryId: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const category = await db.category.findFirst({
    where: { id: categoryId, isActive: true, group: { isActive: true } },
    select: { id: true, specSchema: true },
  });
  if (!category) {
    throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", {
      categoryId: "Choose an active category.",
    });
  }
  return category;
}

type SpecValue = string | number | boolean;

function validateSpecs(
  rawSpecs: Record<string, unknown>,
  rawSchema: unknown,
): Record<string, SpecValue> {
  const parsedSchema = specSchemaDef.safeParse(rawSchema);
  const allowed = new Map((parsedSchema.success ? parsedSchema.data : []).map((field) => [field.key, field]));
  const cleaned: Record<string, SpecValue> = {};
  const fields: Record<string, string> = {};

  for (const [key, value] of Object.entries(rawSpecs)) {
    const def = allowed.get(key);
    if (!def) {
      fields[`specs.${key}`] = "Unknown specification field for this category.";
      continue;
    }
    const kind = def.type ?? "text";
    if (kind === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        fields[`specs.${key}`] = "Enter a number.";
      } else {
        cleaned[key] = value;
      }
    } else if (kind === "boolean") {
      if (typeof value !== "boolean") {
        fields[`specs.${key}`] = "Choose true or false.";
      } else {
        cleaned[key] = value;
      }
    } else if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > 200) {
      fields[`specs.${key}`] = "Enter 1 to 200 characters.";
    } else {
      cleaned[key] = value.trim();
    }
  }

  if (Object.keys(fields).length > 0) {
    throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", fields);
  }
  return cleaned;
}

function slugPrefix(title: string): string {
  const base = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return base || "item";
}

async function requireOwnedItem(id: string, ownerId: string, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<OwnerItemRow> {
  if (!isUuid(id)) throw itemNotFound();
  const item = await db.item.findFirst({ where: { id, deletedAt: null }, select: ownerItemSelect });
  if (!item) throw itemNotFound();
  if (item.ownerId !== ownerId) throw notOwner();
  return item;
}

/** Locks the item row for update inside a transaction before verifying ownership. */
async function lockOwnedItem(tx: Prisma.TransactionClient, id: string, ownerId: string): Promise<OwnerItemRow> {
  if (!isUuid(id)) throw itemNotFound();
  await tx.$queryRaw`SELECT 1 FROM items WHERE id = ${id}::uuid FOR UPDATE`;
  return requireOwnedItem(id, ownerId, tx);
}

function isUniqueViolationOn(error: unknown, constraintPart: string): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") return false;
  const target = error.meta?.["target"];
  if (Array.isArray(target)) return target.some((entry) => String(entry).includes(constraintPart));
  return typeof target === "string" && target.includes(constraintPart);
}

// ── Owner CRUD ─────────────────────────────────────────────────────────────

const MY_ITEMS_ORDER = [
  { field: "createdAt", dir: "desc", type: "date" },
  { field: "id", dir: "asc", type: "uuid" },
] as const satisfies readonly SortKey[];

export async function getMyItems(userId: string, query: MeItemsQuery) {
  const after = whereAfter<Prisma.ItemWhereInput>(MY_ITEMS_ORDER, query.cursor);
  const rows = await prisma.item.findMany({
    where: { ownerId: userId, deletedAt: null, ...(after && { AND: [after] }) },
    orderBy: orderByKeys(MY_ITEMS_ORDER),
    take: query.limit + 1,
    select: { ...ownerItemSelect, createdAt: true },
  });

  const { page, nextCursor } = pageOf(MY_ITEMS_ORDER, rows, query.limit);
  return { data: page.map(toOwnerItem), nextCursor };
}

export async function createItem(userId: string, input: CreateItemInput) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { strikes: true } });
  if (!user) throw new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
  if (user.strikes >= STRIKE_LIMIT) throw suspended();

  const category = await requireActiveCategory(input.categoryId);
  const specs = validateSpecs(input.specs, category.specSchema);
  const prefix = slugPrefix(input.title);

  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = `${prefix}-${randomBytes(2).toString("hex")}`;
    try {
      const created = await prisma.item.create({
        data: {
          ownerId: userId,
          categoryId: category.id,
          slug,
          title: input.title,
          description: input.description,
          inTheBox: input.inTheBox,
          condition: input.condition,
          specs,
          price1dPaise: input.pricesPaise.oneDay,
          price3dPaise: input.pricesPaise.threePlus,
          price7dPaise: input.pricesPaise.sevenPlus,
          depositPaise: input.depositPaise,
          deliveryFeePaise: input.delivery ? input.delivery.feePaise : null,
          deliveryRadiusKm: input.delivery ? input.delivery.radiusKm : null,
          minDays: input.minDays,
          maxDays: input.maxDays,
          area: input.area,
          lat: input.location.lat,
          lng: input.location.lng,
          pickupInstructions: input.pickupInstructions ?? null,
          // Always moderated before going live; never trusts client-supplied status/popular.
          status: "pending_review",
          popular: false,
        },
        select: ownerItemSelect,
      });
      return toOwnerItem(created);
    } catch (error) {
      if (isUniqueViolationOn(error, "slug") && attempt < 4) continue;
      throw error;
    }
  }
  throw new Error("Could not generate a unique listing slug.");
}

export async function setItemPhotos(id: string, userId: string, photos: SetItemPhotosInput) {
  for (const photo of photos) {
    if (!isValidItemPhotoKey(photo.s3Key)) {
      throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", {
        photos: "Use valid uploaded photo keys.",
      });
    }
    if (!isOwnedItemPhotoKey(userId, photo.s3Key)) {
      throw new HttpError(403, "FORBIDDEN", "You can only attach photos you uploaded.");
    }
  }

  return prisma.$transaction(async (tx) => {
    const item = await lockOwnedItem(tx, id, userId);

    await tx.itemPhoto.deleteMany({ where: { itemId: item.id } });
    await tx.itemPhoto.createMany({
      data: photos.map((photo, position) => ({
        itemId: item.id,
        s3Key: photo.s3Key,
        position,
        width: photo.width,
        height: photo.height,
      })),
    });

    const resetForReview = REAPPROVAL_FROM.has(item.status);
    const updated = await tx.item.update({
      where: { id: item.id },
      data: resetForReview ? { status: "pending_review", rejectionReason: null } : { updatedAt: new Date() },
      select: ownerItemSelect,
    });
    return toOwnerItem(updated);
  });
}

const specsObjectSchema = z.record(z.string(), z.unknown());

export async function updateItem(id: string, userId: string, input: UpdateItemInput) {
  return prisma.$transaction(async (tx) => {
    const item = await lockOwnedItem(tx, id, userId);

    const minDays = input.minDays ?? item.minDays;
    const maxDays = input.maxDays ?? item.maxDays;
    if (maxDays < minDays) {
      throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", {
        maxDays: "Maximum days must be at least minimum days.",
      });
    }

    const oneDay = input.pricesPaise?.oneDay ?? item.price1dPaise;
    const threePlus = input.pricesPaise?.threePlus ?? item.price3dPaise;
    const sevenPlus = input.pricesPaise?.sevenPlus ?? item.price7dPaise;
    if (threePlus > oneDay) {
      throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", {
        "pricesPaise.threePlus": "3+ day rate can't exceed the 1-day rate.",
      });
    }
    if (sevenPlus > threePlus) {
      throw new HttpError(400, "VALIDATION_FAILED", "Some fields need fixing.", {
        "pricesPaise.sevenPlus": "7+ day rate can't exceed the 3+ day rate.",
      });
    }

    const targetCategoryId = input.categoryId ?? item.categoryId;
    const category = await requireActiveCategory(targetCategoryId, tx);

    let validatedSpecs: Record<string, SpecValue> | undefined;
    if (input.specs !== undefined) {
      validatedSpecs = validateSpecs(input.specs, category.specSchema);
    } else if (input.categoryId !== undefined && input.categoryId !== item.categoryId) {
      const existingSpecs = specsObjectSchema.safeParse(item.specs);
      validatedSpecs = validateSpecs(existingSpecs.success ? existingSpecs.data : {}, category.specSchema);
    }

    const sensitiveChange =
      input.title !== undefined ||
      input.description !== undefined ||
      input.categoryId !== undefined ||
      input.inTheBox !== undefined ||
      input.specs !== undefined ||
      input.condition !== undefined;

    const resetForReview = sensitiveChange && REAPPROVAL_FROM.has(item.status);

    const data: Prisma.ItemUpdateInput = {
      ...(input.title !== undefined && { title: input.title }),
      ...(input.categoryId !== undefined && { category: { connect: { id: category.id } } }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.inTheBox !== undefined && { inTheBox: input.inTheBox }),
      ...(input.condition !== undefined && { condition: input.condition }),
      ...(validatedSpecs !== undefined && { specs: validatedSpecs }),
      ...(input.pricesPaise !== undefined && {
        price1dPaise: input.pricesPaise.oneDay,
        price3dPaise: input.pricesPaise.threePlus,
        price7dPaise: input.pricesPaise.sevenPlus,
      }),
      ...(input.depositPaise !== undefined && { depositPaise: input.depositPaise }),
      ...(input.delivery !== undefined && {
        deliveryFeePaise: input.delivery ? input.delivery.feePaise : null,
        deliveryRadiusKm: input.delivery ? input.delivery.radiusKm : null,
      }),
      ...(input.minDays !== undefined && { minDays: input.minDays }),
      ...(input.maxDays !== undefined && { maxDays: input.maxDays }),
      ...(input.area !== undefined && { area: input.area }),
      ...(input.location !== undefined && { lat: input.location.lat, lng: input.location.lng }),
      ...(input.pickupInstructions !== undefined && { pickupInstructions: input.pickupInstructions }),
      ...(resetForReview && { status: "pending_review", rejectionReason: null }),
    };

    const updated = await tx.item.update({ where: { id: item.id }, data, select: ownerItemSelect });
    return toOwnerItem(updated);
  });
}

export async function pauseItem(id: string, userId: string) {
  return prisma.$transaction(async (tx) => {
    const item = await lockOwnedItem(tx, id, userId);
    if (item.status !== "live") {
      throw new HttpError(409, "INVALID_TRANSITION", "Only a live listing can be paused.");
    }
    const updated = await tx.item.update({ where: { id: item.id }, data: { status: "paused" }, select: ownerItemSelect });
    return toOwnerItem(updated);
  });
}

export async function resumeItem(id: string, userId: string) {
  return prisma.$transaction(async (tx) => {
    const item = await lockOwnedItem(tx, id, userId);
    if (item.status !== "paused") {
      throw new HttpError(409, "INVALID_TRANSITION", "Only a paused listing can be resumed.");
    }
    const user = await tx.user.findUnique({ where: { id: userId }, select: { strikes: true } });
    if (!user) throw new HttpError(401, "UNAUTHENTICATED", "Log in to continue.");
    if (user.strikes >= STRIKE_LIMIT) throw suspended();

    const updated = await tx.item.update({ where: { id: item.id }, data: { status: "live" }, select: ownerItemSelect });
    return toOwnerItem(updated);
  });
}

export async function deleteItem(id: string, userId: string) {
  await prisma.$transaction(async (tx) => {
    const item = await lockOwnedItem(tx, id, userId);

    const active = await tx.booking.count({ where: { itemId: item.id, status: { in: OPEN_BOOKING } } });
    if (active > 0) {
      throw new HttpError(409, "HAS_ACTIVE_BOOKINGS", "Finish or cancel active bookings before deleting this listing.");
    }

    await tx.item.update({ where: { id: item.id }, data: { deletedAt: new Date() } });
  });
}

// ── Owner blocked dates ────────────────────────────────────────────────────

export async function listItemBlocks(id: string, userId: string) {
  const item = await requireOwnedItem(id, userId);
  const blocks = await prisma.itemBlock.findMany({
    where: { itemId: item.id },
    orderBy: { fromDate: "asc" },
    select: { id: true, fromDate: true, toDate: true, reason: true, createdAt: true },
  });
  return {
    data: blocks.map((block) => ({
      id: block.id,
      from: fromDbDate(block.fromDate),
      to: fromDbDate(block.toDate),
      reason: block.reason,
      createdAt: block.createdAt.toISOString(),
    })),
  };
}

export async function createItemBlock(id: string, userId: string, input: CreateItemBlockInput) {
  return prisma.$transaction(async (tx) => {
    const item = await lockOwnedItem(tx, id, userId);

    const overlap = await tx.booking.count({
      where: {
        itemId: item.id,
        status: { in: ACTIVE_BOOKING },
        startDate: { lte: toDbDate(input.to) },
        endDate: { gt: toDbDate(input.from) },
      },
    });
    if (overlap > 0) {
      throw new HttpError(409, "DATES_TAKEN", "Some of those dates already have a booking.", {
        from: "Some of those dates already have a booking.",
      });
    }

    const block = await tx.itemBlock.create({
      data: {
        itemId: item.id,
        fromDate: toDbDate(input.from),
        toDate: toDbDate(input.to),
        reason: input.reason ?? null,
      },
      select: { id: true, fromDate: true, toDate: true, reason: true, createdAt: true },
    });
    return {
      id: block.id,
      from: fromDbDate(block.fromDate),
      to: fromDbDate(block.toDate),
      reason: block.reason,
      createdAt: block.createdAt.toISOString(),
    };
  });
}

export async function deleteItemBlock(id: string, blockId: string, userId: string) {
  const item = await requireOwnedItem(id, userId);
  if (!isUuid(blockId)) throw new HttpError(404, "NOT_FOUND", "Blocked range not found.");
  const { count } = await prisma.itemBlock.deleteMany({ where: { id: blockId, itemId: item.id } });
  if (count === 0) throw new HttpError(404, "NOT_FOUND", "Blocked range not found.");
}

// ── Reports ────────────────────────────────────────────────────────────────

export async function reportItem(idOrSlug: string, userId: string, input: ReportItemInput) {
  const item = await prisma.item.findFirst({
    where: { AND: [visible, byIdOrSlug(idOrSlug)] },
    select: { id: true, ownerId: true },
  });
  if (!item) throw itemNotFound();
  if (item.ownerId === userId) {
    throw new HttpError(422, "CANNOT_REPORT_OWN_ITEM", "You can't report your own listing.");
  }

  const select = { id: true, itemId: true, reason: true, details: true, createdAt: true } satisfies Prisma.ItemReportSelect;

  try {
    const created = await prisma.itemReport.create({
      data: {
        itemId: item.id,
        reporterId: userId,
        reason: input.reason,
        details: input.details || null,
      },
      select,
    });
    return {
      created: true,
      report: {
        id: created.id,
        itemId: created.itemId,
        reason: created.reason,
        details: created.details,
        createdAt: created.createdAt.toISOString(),
      },
    };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const existing = await prisma.itemReport.findUniqueOrThrow({
        where: { itemId_reporterId: { itemId: item.id, reporterId: userId } },
        select,
      });
      return {
        created: false,
        report: {
          id: existing.id,
          itemId: existing.itemId,
          reason: existing.reason,
          details: existing.details,
          createdAt: existing.createdAt.toISOString(),
        },
      };
    }
    throw error;
  }
}
