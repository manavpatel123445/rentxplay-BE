import { z } from "zod";
import { addDays, daysBetween, isoDate, todayInKolkata } from "../../lib/dates.ts";

/** Query strings send `?q=` for an empty box; treat that as "not given". */
const blank = (value: unknown) => (value === "" ? undefined : value);
const optional = <S extends z.ZodType>(schema: S) => z.preprocess(blank, schema.optional());

const slug = z.string().trim().toLowerCase().max(60, "Use a category slug like cameras.");

/** Pickup on or after today (India), return after pickup. Adds field errors like a form expects. */
function checkRentalDates(dates: { from?: string | undefined; to?: string | undefined }, ctx: z.RefinementCtx) {
  const { from, to } = dates;
  if (from === undefined || to === undefined) return;
  if (from < todayInKolkata()) {
    ctx.addIssue({ code: "custom", path: ["from"], message: "Pick a pickup date from today on." });
  }
  if (to <= from) {
    ctx.addIssue({ code: "custom", path: ["to"], message: "Pick a return date after the pickup date." });
  }
}

/** Largest value a Postgres `integer` (the price columns) can hold. */
const MAX_PAISE = 2_147_483_647;

export const SORTS = ["recommended", "price", "rating", "newest"] as const;

/** GET /items. `near`, `radiusKm` and `sort=distance` are Phase 2 (PostGIS). */
export const searchQuerySchema = z
  .object({
    q: optional(z.string().trim().max(100, "Use 100 characters or fewer.")),
    group: optional(slug),
    category: optional(slug),
    area: optional(z.string().trim().max(60, "Use 60 characters or fewer.")),
    from: optional(isoDate("Pick a pickup date.")),
    to: optional(isoDate("Pick a return date.")),
    delivery: optional(z.enum(["true", "false"], { error: "Use true or false." }).transform((v) => v === "true")),
    maxPricePaise: optional(
      z.coerce
        .number({ error: "Use a whole number of paise." })
        .int("Use a whole number of paise.")
        .positive("Use a price above 0.")
        // Prices are 32-bit integers in the database; anything larger would fail there.
        .max(MAX_PAISE, "That price is too high."),
    ),
    sort: z.preprocess(blank, z.enum(SORTS, { error: `Sort by ${SORTS.join(", ")}.` }).default("recommended")),
    limit: z.preprocess(blank, z.coerce.number().int().min(1).max(50, "Ask for at most 50.").default(20)),
    cursor: optional(z.string().max(200)),
  })
  .superRefine((query, ctx) => {
    if ((query.from === undefined) !== (query.to === undefined)) {
      const missing = query.from === undefined ? "from" : "to";
      ctx.addIssue({ code: "custom", path: [missing], message: "Pick both dates, or neither." });
      return;
    }
    checkRentalDates(query, ctx);
  });

export type SearchQuery = z.output<typeof searchQuerySchema>;

/** The longest window one availability request may cover. */
export const MAX_WINDOW_DAYS = 366;

/** GET /items/:id/availability. Defaults to the next 90 days. */
export const availabilityQuerySchema = z
  .object({
    from: optional(isoDate("Use a date like 2026-12-10.")),
    to: optional(isoDate("Use a date like 2026-12-10.")),
  })
  .transform(({ from, to }) => {
    const start = from ?? todayInKolkata();
    return { from: start, to: to ?? addDays(start, 90) };
  })
  .superRefine(({ from, to }, ctx) => {
    if (to < from) ctx.addIssue({ code: "custom", path: ["to"], message: "Pick an end date on or after the start date." });
    else if (daysBetween(from, to) > MAX_WINDOW_DAYS) {
      ctx.addIssue({ code: "custom", path: ["to"], message: `Ask for at most ${MAX_WINDOW_DAYS} days at a time.` });
    }
  });

/** POST /items/:id/quote, and later the body of POST /bookings. */
export const quoteSchema = z
  .object({
    from: isoDate("Pick a pickup date."),
    to: isoDate("Pick a return date."),
    handover: z.enum(["pickup", "delivery"], { error: "Choose pickup or delivery." }),
    /** A saved address of the caller; checked against the owner's delivery radius. */
    addressId: z.uuid("Choose one of your saved addresses.").optional(),
  })
  .superRefine(checkRentalDates);

export type QuoteInput = z.output<typeof quoteSchema>;

// ── Owner listings & reporting ─────────────────────────────────────────────

export const meItemsQuerySchema = z.object({
  limit: z.preprocess(blank, z.coerce.number().int().min(1).max(50, "Ask for at most 50.").default(20)),
  cursor: optional(z.string().max(200)),
});
export type MeItemsQuery = z.output<typeof meItemsQuerySchema>;

const positivePaise = (label: string) =>
  z
    .number({ error: `Enter ${label} in paise.` })
    .int("Use a whole number of paise.")
    .positive(`Use ${label} above 0.`)
    .max(MAX_PAISE, "That price is too high.");

const pricesPaiseSchema = z
  .object({
    oneDay: positivePaise("a 1-day rate"),
    threePlus: positivePaise("a 3+ day rate"),
    sevenPlus: positivePaise("a 7+ day rate"),
  })
  .superRefine((p, ctx) => {
    if (p.threePlus > p.oneDay) {
      ctx.addIssue({ code: "custom", path: ["threePlus"], message: "3+ day rate can't exceed the 1-day rate." });
    }
    if (p.sevenPlus > p.threePlus) {
      ctx.addIssue({ code: "custom", path: ["sevenPlus"], message: "7+ day rate can't exceed the 3+ day rate." });
    }
  });

const deliverySchema = z
  .object({
    feePaise: z
      .number({ error: "Enter a delivery fee in paise." })
      .int("Use a whole number of paise.")
      .min(0, "Delivery fee cannot be negative.")
      .max(MAX_PAISE, "That fee is too high."),
    radiusKm: z
      .number({ error: "Enter a delivery radius in km." })
      .int("Use a whole number of km.")
      .min(1, "Delivery radius must be at least 1 km.")
      .max(50, "Delivery radius can be at most 50 km."),
  })
  .nullable();

const locationSchema = z.object({
  lat: z.number({ error: "Enter latitude." }).min(-90).max(90),
  lng: z.number({ error: "Enter longitude." }).min(-180).max(180),
});

const itemFields = {
  title: z
    .string({ error: "Enter a title." })
    .trim()
    .min(5, "Use at least 5 characters.")
    .max(80, "Use 80 characters or fewer."),
  categoryId: z.uuid("Choose a category."),
  description: z
    .string({ error: "Describe your item." })
    .trim()
    .min(10, "Write at least 10 characters about the item.")
    .max(2000, "Use 2,000 characters or fewer."),
  inTheBox: z.array(z.string().trim().min(1, "Item cannot be empty.").max(80, "Use 80 characters or fewer.")).max(20, "List at most 20 items."),
  condition: z.enum(["like_new", "good", "fair"], { error: "Choose like_new, good, or fair." }),
  specs: z.record(z.string().max(60), z.union([z.string().trim().max(200), z.number(), z.boolean()])),
  pricesPaise: pricesPaiseSchema,
  depositPaise: z
    .number({ error: "Enter a deposit in paise." })
    .int("Use a whole number of paise.")
    .min(0, "Deposit cannot be negative.")
    .max(MAX_PAISE, "That deposit is too high."),
  delivery: deliverySchema,
  minDays: z.number({ error: "Enter minimum days." }).int().min(1, "Minimum is at least 1 day.").max(30, "Minimum can be at most 30 days."),
  maxDays: z.number({ error: "Enter maximum days." }).int().min(1, "Maximum is at least 1 day.").max(30, "Maximum can be at most 30 days."),
  area: z.string({ error: "Enter an area." }).trim().min(2, "Enter an area.").max(60, "Use 60 characters or fewer."),
  location: locationSchema,
  pickupInstructions: z.string().trim().min(1, "Pickup instructions cannot be empty.").max(500, "Use 500 characters or fewer.").nullable(),
};

/** POST /items. Unrecognized keys (status, popular, ownerId, etc.) are stripped by Zod. */
export const createItemSchema = z
  .object({
    title: itemFields.title,
    categoryId: itemFields.categoryId,
    description: itemFields.description,
    inTheBox: itemFields.inTheBox.default([]),
    condition: itemFields.condition,
    specs: itemFields.specs.default({}),
    pricesPaise: itemFields.pricesPaise,
    depositPaise: itemFields.depositPaise,
    delivery: itemFields.delivery,
    minDays: itemFields.minDays.default(1),
    maxDays: itemFields.maxDays.default(30),
    area: itemFields.area,
    location: itemFields.location,
    pickupInstructions: itemFields.pickupInstructions.optional(),
  })
  .superRefine(({ minDays, maxDays }, ctx) => {
    if (maxDays < minDays) {
      ctx.addIssue({ code: "custom", path: ["maxDays"], message: "Maximum days must be at least minimum days." });
    }
  });

export type CreateItemInput = z.output<typeof createItemSchema>;

/** PATCH /items/:id. Only explicit allowlisted fields can be updated. */
export const updateItemSchema = z
  .object({
    title: itemFields.title.optional(),
    categoryId: itemFields.categoryId.optional(),
    description: itemFields.description.optional(),
    inTheBox: itemFields.inTheBox.optional(),
    condition: itemFields.condition.optional(),
    specs: itemFields.specs.optional(),
    pricesPaise: itemFields.pricesPaise.optional(),
    depositPaise: itemFields.depositPaise.optional(),
    delivery: itemFields.delivery.optional(),
    minDays: itemFields.minDays.optional(),
    maxDays: itemFields.maxDays.optional(),
    area: itemFields.area.optional(),
    location: itemFields.location.optional(),
    pickupInstructions: itemFields.pickupInstructions.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.minDays !== undefined && input.maxDays !== undefined && input.maxDays < input.minDays) {
      ctx.addIssue({ code: "custom", path: ["maxDays"], message: "Maximum days must be at least minimum days." });
    }
  });

export type UpdateItemInput = z.output<typeof updateItemSchema>;

const photoEntrySchema = z.object({
  s3Key: z.string({ error: "Provide an s3Key." }).trim().min(1).max(300),
  width: z.number().int().min(1).max(20_000).nullable().optional(),
  height: z.number().int().min(1).max(20_000).nullable().optional(),
});

/** PUT /items/:id/photos. Accepts either `{ photos: [{ s3Key, width?, height? }] }` or `{ s3Keys: [...] }` (3–8). */
export const setItemPhotosSchema = z
  .union([
    z.object({
      photos: z.array(photoEntrySchema).min(3, "Add at least 3 photos.").max(8, "Use at most 8 photos."),
    }),
    z.object({
      s3Keys: z.array(z.string().trim().min(1).max(300)).min(3, "Add at least 3 photos.").max(8, "Use at most 8 photos."),
    }),
  ])
  .transform((value) =>
    "photos" in value
      ? value.photos.map((photo) => ({ s3Key: photo.s3Key, width: photo.width ?? null, height: photo.height ?? null }))
      : value.s3Keys.map((s3Key) => ({ s3Key, width: null, height: null })),
  )
  .superRefine((photos, ctx) => {
    if (new Set(photos.map((photo) => photo.s3Key)).size !== photos.length) {
      ctx.addIssue({ code: "custom", path: ["photos"], message: "Each photo can only be listed once." });
    }
  });

export type SetItemPhotosInput = z.output<typeof setItemPhotosSchema>;

/** POST /items/:id/blocks. Inclusive dates. */
export const createItemBlockSchema = z
  .object({
    from: isoDate("Pick a start date."),
    to: isoDate("Pick an end date."),
    reason: z.string().trim().min(1, "Reason cannot be empty.").max(200, "Use 200 characters or fewer.").optional(),
  })
  .superRefine(({ from, to }, ctx) => {
    if (from < todayInKolkata()) {
      ctx.addIssue({ code: "custom", path: ["from"], message: "Pick a start date from today on." });
    }
    if (to < from) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "Pick an end date on or after the start date." });
    } else if (daysBetween(from, to) > MAX_WINDOW_DAYS) {
      ctx.addIssue({ code: "custom", path: ["to"], message: `Block at most ${MAX_WINDOW_DAYS} days at a time.` });
    }
  });

export type CreateItemBlockInput = z.output<typeof createItemBlockSchema>;

export const REPORT_REASONS = ["scam", "wrong", "prohibited", "other"] as const;

/** POST /items/:idOrSlug/reports. */
export const reportItemSchema = z
  .object({
    reason: z.enum(REPORT_REASONS, { error: "Choose what is wrong with this listing." }),
    details: z.string().trim().max(500, "Keep the details under 500 characters.").optional(),
  })
  .superRefine(({ reason, details }, ctx) => {
    if (reason === "other" && !details) {
      ctx.addIssue({ code: "custom", path: ["details"], message: "Tell us what is wrong, so we know what to check." });
    }
  });

export type ReportItemInput = z.output<typeof reportItemSchema>;
