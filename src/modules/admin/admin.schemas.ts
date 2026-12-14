import { z } from "zod";

const blank = (value: unknown) => (value === "" ? undefined : value);

export const ITEM_STATUSES = ["draft", "pending_review", "live", "paused", "rejected"] as const;

export const adminItemsQuerySchema = z.object({
  status: z.preprocess(blank, z.enum(ITEM_STATUSES, { error: "Choose draft, pending_review, live, paused, or rejected." }).default("pending_review")),
  limit: z.preprocess(blank, z.coerce.number().int().min(1).max(50, "Ask for at most 50.").default(20)),
  cursor: z.preprocess(blank, z.string().max(200).optional()),
});

export type AdminItemsQuery = z.output<typeof adminItemsQuerySchema>;

const page = {
  limit: z.preprocess(blank, z.coerce.number().int().min(1).max(50, "Ask for at most 50.").default(20)),
  cursor: z.preprocess(blank, z.string().max(200).optional()),
};

export const REPORT_REASONS = ["scam", "wrong", "prohibited", "other"] as const;

/** GET /admin/reports and GET /admin/items/:id/reports: newest first, optionally one reason. */
export const adminReportsQuerySchema = z.object({
  reason: z.preprocess(blank, z.enum(REPORT_REASONS, { error: "Choose scam, wrong, prohibited, or other." }).optional()),
  ...page,
});

export type AdminReportsQuery = z.output<typeof adminReportsQuerySchema>;

/** GET /admin/users: `q` matches part of the email, name or phone. */
export const adminUsersQuerySchema = z.object({
  q: z.preprocess(blank, z.string().trim().min(2, "Type at least 2 characters.").max(100, "Use 100 characters or fewer.").optional()),
  status: z.preprocess(blank, z.enum(["all", "active", "blocked"], { error: "Choose all, active, or blocked." }).default("all")),
  role: z.preprocess(blank, z.enum(["user", "admin"], { error: "Choose user or admin." }).optional()),
  ...page,
});

export type AdminUsersQuery = z.output<typeof adminUsersQuerySchema>;

export const rejectItemSchema = z.object({
  reason: z
    .string({ error: "Explain why this listing is rejected." })
    .trim()
    .min(1, "Give a reason for rejecting this listing.")
    .max(500, "Use 500 characters or fewer."),
});

export type RejectItemInput = z.output<typeof rejectItemSchema>;

export const BOOKING_STATUSES = [
  "requested",
  "approved",
  "paid",
  "picked_up",
  "returned",
  "completed",
  "rejected",
  "expired",
  "cancelled",
  "disputed",
] as const;

/** GET /admin/bookings: newest first. `q` matches the booking code, the item title or either party's email. */
export const adminBookingsQuerySchema = z.object({
  status: z.preprocess(
    blank,
    z.enum(BOOKING_STATUSES, { error: `Choose one of: ${BOOKING_STATUSES.join(", ")}.` }).optional(),
  ),
  q: z.preprocess(blank, z.string().trim().min(2, "Type at least 2 characters.").max(100, "Use 100 characters or fewer.").optional()),
  ...page,
});

export type AdminBookingsQuery = z.output<typeof adminBookingsQuerySchema>;

/** GET /admin/disputes: open ones oldest first (first come, first decided), resolved ones newest first. */
export const adminDisputesQuerySchema = z.object({
  status: z.preprocess(blank, z.enum(["open", "resolved"], { error: "Choose open or resolved." }).default("open")),
  ...page,
});

export type AdminDisputesQuery = z.output<typeof adminDisputesQuerySchema>;
