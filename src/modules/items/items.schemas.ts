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
