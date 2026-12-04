import { z } from "zod";

const blank = (value: unknown) => (value === "" ? undefined : value);

export const ITEM_STATUSES = ["draft", "pending_review", "live", "paused", "rejected"] as const;

export const adminItemsQuerySchema = z.object({
  status: z.preprocess(blank, z.enum(ITEM_STATUSES, { error: "Choose draft, pending_review, live, paused, or rejected." }).default("pending_review")),
  limit: z.preprocess(blank, z.coerce.number().int().min(1).max(50, "Ask for at most 50.").default(20)),
  cursor: z.preprocess(blank, z.string().max(200).optional()),
});

export type AdminItemsQuery = z.output<typeof adminItemsQuerySchema>;

export const rejectItemSchema = z.object({
  reason: z
    .string({ error: "Explain why this listing is rejected." })
    .trim()
    .min(1, "Give a reason for rejecting this listing.")
    .max(500, "Use 500 characters or fewer."),
});

export type RejectItemInput = z.output<typeof rejectItemSchema>;
