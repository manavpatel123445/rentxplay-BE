import { env } from "../../config/env.ts";
import type { Prisma } from "../../generated/prisma/client.ts";
import type { BookingStatus } from "../../generated/prisma/enums.ts";
import { prisma } from "../../lib/db.ts";
import { addDays, daysBetween, fromDbDate, toDbDate, todayInKolkata } from "../../lib/dates.ts";
import { coarse, distanceKm } from "../../lib/geo.ts";
import { HttpError } from "../../lib/http-error.ts";
import { orderByKeys, pageOf, type SortKey, whereAfter } from "../../lib/pagination.ts";
import { type PriceTiers, quote, rentFor } from "../../lib/pricing.ts";
import { isUuid } from "../../lib/validate.ts";
import type { QuoteInput, SearchQuery } from "./items.schemas.ts";

/** Bookings that hold the item's dates (the same set as the bookings_no_overlap constraint). */
export const ACTIVE_BOOKING: BookingStatus[] = ["approved", "paid", "picked_up"];

/** What anyone may see: live, not deleted, owner in good standing, category and group switched on. */
export const visible = {
  status: "live",
  deletedAt: null,
  owner: { blockedAt: null, deletedAt: null },
  category: { isActive: true, group: { isActive: true } },
} satisfies Prisma.ItemWhereInput;

/**
 * Items with no owner block and no active booking in the rental [from, to). Blocks are
 * inclusive; bookings are [start, end), so the return day is free for the next renter.
 */
export function freeBetween(from: string, to: string): Prisma.ItemWhereInput {
  return {
    blocks: { none: { fromDate: { lt: toDbDate(to) }, toDate: { gte: toDbDate(from) } } },
    bookings: { none: { status: { in: ACTIVE_BOOKING }, startDate: { lt: toDbDate(to) }, endDate: { gt: toDbDate(from) } } },
  };
}

export const byIdOrSlug = (idOrSlug: string): Prisma.ItemWhereInput =>
  isUuid(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug };

export const itemNotFound = () => new HttpError(404, "NOT_FOUND", "This item isn't available. It may have been removed.");

export const mediaUrl = (key: string) => `${env.mediaBaseUrl}/${key}`;
export const ratingOf = (avg: Prisma.Decimal | null) => (avg === null ? null : avg.toNumber());
export const pricesOf = (item: { price1dPaise: number; price3dPaise: number; price7dPaise: number }): PriceTiers => ({
  oneDay: item.price1dPaise,
  threePlus: item.price3dPaise,
  sevenPlus: item.price7dPaise,
});

// ── Search ────────────────────────────────────────────────────────────────

const cardSelect = {
  id: true,
  slug: true,
  title: true,
  area: true,
  price1dPaise: true,
  price3dPaise: true,
  price7dPaise: true,
  deliveryFeePaise: true,
  depositPaise: true,
  minDays: true,
  maxDays: true,
  ratingAvg: true,
  ratingCount: true,
  popular: true,
  category: { select: { slug: true, name: true } },
  photos: { select: { s3Key: true }, orderBy: { position: "asc" }, take: 1 },
  owner: { select: { id: true, name: true, kycStatus: true } },
} satisfies Prisma.ItemSelect;

/** Days ahead that search cards carry booked and blocked days for (the card's calendar). */
export const CARD_AVAILABILITY_DAYS = 180;

type CardRow = Prisma.ItemGetPayload<{ select: typeof cardSelect }>;

/** The search result shape (the web ItemCard). The exact location is never returned. */
function toCard(item: CardRow) {
  const cover = item.photos[0];
  return {
    id: item.id,
    slug: item.slug,
    title: item.title,
    category: item.category,
    coverPhotoUrl: cover ? mediaUrl(cover.s3Key) : null,
    pricesPaise: pricesOf(item),
    deliveryFeePaise: item.deliveryFeePaise,
    depositPaise: item.depositPaise,
    minDays: item.minDays,
    maxDays: item.maxDays,
    /** Public: never email or phone. The detail adds rating, rentals and reply time. */
    owner: { id: item.owner.id, name: item.owner.name, verified: item.owner.kycStatus === "verified" },
    area: item.area,
    /** Phase 2 (search near a point). */
    distanceKm: null,
    rating: ratingOf(item.ratingAvg),
    reviewCount: item.ratingCount,
    popular: item.popular,
  };
}

const RATING: readonly SortKey[] = [
  { field: "ratingAvg", dir: "desc", type: "decimal", nullsLast: true },
  { field: "ratingCount", dir: "desc", type: "number" },
];
const ID: SortKey = { field: "id", dir: "asc", type: "uuid" };

/** Each sort ends with the id so the order is total and the keyset cursor is exact. */
const ORDER: Record<SearchQuery["sort"], readonly SortKey[]> = {
  recommended: [{ field: "popular", dir: "desc", type: "boolean" }, ...RATING, { field: "createdAt", dir: "desc", type: "date" }, ID],
  price: [{ field: "price1dPaise", dir: "asc", type: "number" }, ID],
  rating: [...RATING, ID],
  newest: [{ field: "createdAt", dir: "desc", type: "date" }, ID],
};

export async function searchItems(query: SearchQuery) {
  const filters: Prisma.ItemWhereInput[] = [visible];

  // Every word must appear in the title or description. Trigram indexes (pg_trgm) serve these ILIKEs;
  // Phase 2: Postgres full-text search for ranking and word stems.
  for (const word of (query.q ?? "").split(/\s+/).filter(Boolean).slice(0, 5)) {
    // Prisma passes `contains` to LIKE as is, so % and _ would act as wildcards. Match them literally.
    const literal = word.replace(/[\\%_]/g, (char) => `\\${char}`);
    filters.push({
      OR: [{ title: { contains: literal, mode: "insensitive" } }, { description: { contains: literal, mode: "insensitive" } }],
    });
  }
  if (query.group) filters.push({ category: { group: { slug: query.group } } });
  if (query.category) filters.push({ category: { slug: query.category } });
  // `area` is citext: plain equality ignores case and uses items_area_idx (ILIKE could not).
  if (query.area) filters.push({ area: query.area });
  if (query.delivery !== undefined) filters.push({ deliveryFeePaise: query.delivery ? { not: null } : null });
  if (query.maxPricePaise !== undefined) filters.push({ price1dPaise: { lte: query.maxPricePaise } });

  // With dates: only items free then that allow a rental of that length.
  const days = query.from && query.to ? daysBetween(query.from, query.to) : undefined;
  if (query.from && query.to && days !== undefined) {
    filters.push(freeBetween(query.from, query.to), { minDays: { lte: days }, maxDays: { gte: days } });
  }

  const keys = ORDER[query.sort];
  const after = whereAfter<Prisma.ItemWhereInput>(keys, query.cursor);
  const rows = await prisma.item.findMany({
    where: { AND: after ? [...filters, after] : filters },
    orderBy: orderByKeys(keys),
    take: query.limit + 1,
    select: { ...cardSelect, createdAt: true },
  });

  const { page, nextCursor } = pageOf(keys, rows, query.limit);
  // Booked and blocked days for the whole page in two queries, so a list needs no call per item.
  const today = todayInKolkata();
  const window = { from: today, to: addDays(today, CARD_AVAILABILITY_DAYS) };
  const unavailable = await unavailableDays(
    page.map((item) => item.id),
    window,
  );
  return {
    data: page.map((item) => ({
      ...toCard(item),
      ...(days !== undefined && { quote: rentFor(pricesOf(item), days) }),
      unavailable: unavailable.get(item.id) ?? [],
    })),
    nextCursor,
  };
}

// ── Detail ────────────────────────────────────────────────────────────────

const REVIEWS_ON_DETAIL = 5;

export async function getItem(idOrSlug: string) {
  const item = await prisma.item.findFirst({
    where: { AND: [visible, byIdOrSlug(idOrSlug)] },
    select: {
      ...cardSelect,
      description: true,
      inTheBox: true,
      condition: true,
      specs: true,
      depositPaise: true,
      deliveryRadiusKm: true,
      minDays: true,
      maxDays: true,
      category: { select: { slug: true, name: true, rulesNote: true } },
      photos: { select: { s3Key: true, width: true, height: true }, orderBy: { position: "asc" } },
      owner: {
        select: { id: true, name: true, area: true, ratingAvg: true, ratingCount: true, kycStatus: true, replyHours: true },
      },
    },
  });
  if (!item) throw itemNotFound();

  const [rentals, reviews] = await Promise.all([
    prisma.booking.count({ where: { ownerId: item.owner.id, status: "completed" } }),
    prisma.review.findMany({
      where: { itemId: item.id },
      orderBy: { createdAt: "desc" },
      take: REVIEWS_ON_DETAIL,
      select: { id: true, rating: true, text: true, createdAt: true, author: { select: { name: true } } },
    }),
  ]);

  const { category, owner, photos } = item;
  return {
    ...toCard(item),
    category: { slug: category.slug, name: category.name },
    description: item.description,
    inTheBox: item.inTheBox,
    condition: item.condition,
    specs: item.specs,
    photos: photos.map((photo) => ({ url: mediaUrl(photo.s3Key), width: photo.width, height: photo.height })),
    depositPaise: item.depositPaise,
    deliveryRadiusKm: item.deliveryRadiusKm,
    minDays: item.minDays,
    maxDays: item.maxDays,
    rulesNote: category.rulesNote,
    /** Public profile: never email or phone. */
    owner: {
      id: owner.id,
      name: owner.name,
      area: owner.area,
      rating: ratingOf(owner.ratingAvg),
      reviewCount: owner.ratingCount,
      rentals,
      verified: owner.kycStatus === "verified",
      replyHours: owner.replyHours,
    },
    reviews: reviews.map((review) => ({
      id: review.id,
      rating: review.rating,
      text: review.text,
      authorName: review.author.name,
      createdAt: review.createdAt.toISOString(),
    })),
  };
}

// ── Availability ──────────────────────────────────────────────────────────

type DateRange = { from: string; to: string };

/** Booked and blocked days between `from` and `to`, as inclusive ranges for the calendar. */
export async function getAvailability(idOrSlug: string, window: DateRange) {
  const item = await prisma.item.findFirst({ where: { AND: [visible, byIdOrSlug(idOrSlug)] }, select: { id: true } });
  if (!item) throw itemNotFound();
  const unavailable = await unavailableDays([item.id], window);
  return { ...window, unavailable: unavailable.get(item.id) ?? [] };
}

/** Booked and blocked days of each item between `from` and `to`, sorted, by item id. */
async function unavailableDays(itemIds: string[], window: DateRange): Promise<Map<string, DateRange[]>> {
  const byItem = new Map<string, DateRange[]>();
  if (itemIds.length === 0) return byItem;
  const [blocks, bookings] = await Promise.all([
    prisma.itemBlock.findMany({
      where: { itemId: { in: itemIds }, fromDate: { lte: toDbDate(window.to) }, toDate: { gte: toDbDate(window.from) } },
      select: { itemId: true, fromDate: true, toDate: true },
    }),
    prisma.booking.findMany({
      where: {
        itemId: { in: itemIds },
        status: { in: ACTIVE_BOOKING },
        startDate: { lte: toDbDate(window.to) },
        endDate: { gt: toDbDate(window.from) },
      },
      select: { itemId: true, startDate: true, endDate: true },
    }),
  ]);
  // The owner's reason for a block is private, and who booked is nobody else's business: ranges only.
  const add = (itemId: string, range: DateRange) => byItem.set(itemId, [...(byItem.get(itemId) ?? []), range]);
  for (const block of blocks) add(block.itemId, { from: fromDbDate(block.fromDate), to: fromDbDate(block.toDate) });
  // A booking frees its return day, so its last unavailable day is the day before.
  for (const booking of bookings) add(booking.itemId, { from: fromDbDate(booking.startDate), to: addDays(fromDbDate(booking.endDate), -1) });
  for (const ranges of byItem.values()) ranges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return byItem;
}

// ── Quote ─────────────────────────────────────────────────────────────────

/**
 * Checks that the item can be rented on these terms and prices it. POST /bookings will run the
 * same checks before saving, so a quote the client showed is the price that gets charged.
 */
export async function quoteItem(idOrSlug: string, input: QuoteInput, callerId: string | undefined) {
  const item = await prisma.item.findFirst({
    where: { AND: [visible, byIdOrSlug(idOrSlug)] },
    select: {
      id: true,
      price1dPaise: true,
      price3dPaise: true,
      price7dPaise: true,
      depositPaise: true,
      deliveryFeePaise: true,
      deliveryRadiusKm: true,
      minDays: true,
      maxDays: true,
      lat: true,
      lng: true,
    },
  });
  if (!item) throw itemNotFound();

  const days = daysBetween(input.from, input.to);
  if (days < item.minDays) {
    throw new HttpError(422, "BELOW_MIN_DAYS", `This item rents for at least ${item.minDays} ${item.minDays === 1 ? "day" : "days"}.`, {
      to: `Pick at least ${item.minDays} ${item.minDays === 1 ? "day" : "days"}.`,
    });
  }
  if (days > item.maxDays) {
    throw new HttpError(422, "ABOVE_MAX_DAYS", `This item rents for at most ${item.maxDays} days.`, {
      to: `Pick at most ${item.maxDays} days.`,
    });
  }

  if (input.handover === "delivery") {
    if (item.deliveryFeePaise === null || item.deliveryRadiusKm === null) {
      throw new HttpError(422, "DELIVERY_NOT_OFFERED", "The owner doesn't deliver this item. Choose pickup.", {
        handover: "The owner doesn't deliver this item. Choose pickup.",
      });
    }
    if (input.addressId !== undefined) {
      await checkDeliveryRadius(input.addressId, callerId, item, item.deliveryRadiusKm);
    }
  }

  const clash = await prisma.item.count({ where: { id: item.id, NOT: freeBetween(input.from, input.to) } });
  if (clash > 0) {
    throw new HttpError(409, "DATES_TAKEN", "Those dates are already taken. Pick other dates.", {
      from: "Those dates are already taken. Pick other dates.",
    });
  }

  return quote(
    { prices: pricesOf(item), depositPaise: item.depositPaise, deliveryFeePaise: item.deliveryFeePaise },
    days,
    input.handover,
  );
}

async function checkDeliveryRadius(
  addressId: string,
  callerId: string | undefined,
  itemLocation: { lat: number; lng: number },
  radiusKm: number,
) {
  if (callerId === undefined) throw new HttpError(401, "UNAUTHENTICATED", "Log in to use a saved address.");
  const address = await prisma.address.findFirst({ where: { id: addressId, userId: callerId }, select: { lat: true, lng: true } });
  if (!address) {
    throw new HttpError(404, "NOT_FOUND", "That address isn't one of yours.", { addressId: "Choose one of your saved addresses." });
  }
  // Measured from the item's ~1 km grid square, not its exact point: repeated quotes with chosen
  // addresses could otherwise pin down where the owner lives. Costs up to ~0.8 km of accuracy.
  if (distanceKm(coarse(itemLocation), address) > radiusKm) {
    throw new HttpError(422, "OUTSIDE_DELIVERY_RADIUS", `The owner delivers only within ${radiusKm} km. Choose pickup or another address.`, {
      addressId: `The owner delivers only within ${radiusKm} km.`,
    });
  }
}
