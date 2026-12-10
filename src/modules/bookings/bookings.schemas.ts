import { z } from "zod";
import { quoteSchema } from "../items/items.schemas.ts";

const blank = (value: unknown) => (value === "" ? undefined : value);

/** POST /bookings: the quote's fields plus the item. Delivery needs a saved address. */
export const createBookingSchema = quoteSchema
  .and(z.object({ itemId: z.string({ error: "Choose an item to rent." }).trim().min(1, "Choose an item to rent.").max(200) }))
  .superRefine((input, ctx) => {
    if (input.handover === "delivery" && input.addressId === undefined) {
      ctx.addIssue({ code: "custom", path: ["addressId"], message: "Choose where to deliver it." });
    }
  });

export type CreateBookingInput = z.output<typeof createBookingSchema>;

/** Which statuses each tab of "My bookings" shows, per side. */
export const TABS = {
  renter: {
    requested: ["requested", "approved"],
    upcoming: ["paid"],
    active: ["picked_up", "returned", "disputed"],
    past: ["completed", "rejected", "expired", "cancelled"],
  },
  owner: {
    requests: ["requested"],
    upcoming: ["approved", "paid"],
    active: ["picked_up", "returned", "disputed"],
    past: ["completed", "rejected", "expired", "cancelled"],
  },
} as const;

export const myBookingsQuerySchema = z
  .object({
    role: z.preprocess(blank, z.enum(["renter", "owner"], { error: "Choose renter or owner." }).default("renter")),
    tab: z.preprocess(blank, z.string().max(20).optional()),
    limit: z.preprocess(blank, z.coerce.number().int().min(1).max(50, "Ask for at most 50.").default(20)),
    cursor: z.preprocess(blank, z.string().max(200).optional()),
  })
  .superRefine((query, ctx) => {
    if (query.tab !== undefined && !Object.hasOwn(TABS[query.role], query.tab)) {
      ctx.addIssue({ code: "custom", path: ["tab"], message: `Choose ${Object.keys(TABS[query.role]).join(", ")}.` });
    }
  });

export type MyBookingsQuery = z.output<typeof myBookingsQuerySchema>;

const optionalReason = z.object({
  reason: z.preprocess(blank, z.string({ error: "Write the reason as text." }).trim().max(500, "Use 500 characters or fewer.").optional()),
});

export const rejectBookingSchema = optionalReason;
export const cancelBookingSchema = optionalReason;
export type ReasonInput = z.output<typeof optionalReason>;
