import { z } from "zod";
import { itemPhotoUploadSchema } from "../uploads/uploads.schemas.ts";

const blank = (value: unknown) => (value === "" ? undefined : value);

const stage = z.enum(["pickup", "return"], { error: "Choose pickup or return." });

/** POST /bookings/:id/photos/uploads: signed upload URLs, like item photos, for one stage. */
export const handoverUploadSchema = itemPhotoUploadSchema.and(z.object({ stage }));
export type HandoverUploadInput = z.output<typeof handoverUploadSchema>;

/** POST /bookings/:id/photos: the keys the uploads were stored under. */
export const handoverPhotosSchema = z.object({
  stage,
  keys: z
    .array(z.string({ error: "Send the photo keys you uploaded." }).trim().min(1).max(200), { error: "Send the photo keys you uploaded." })
    .min(1, "Add at least 1 photo.")
    .max(8, "Add at most 8 photos at once."),
});
export type HandoverPhotosInput = z.output<typeof handoverPhotosSchema>;

/** POST /bookings/:id/dispute. The owner says how much of the deposit they ask to keep. */
export const disputeSchema = z.object({
  reason: z
    .string({ error: "Say what went wrong." })
    .trim()
    .min(10, "Say what went wrong in at least 10 characters.")
    .max(1000, "Use 1,000 characters or fewer."),
  claimPaise: z.preprocess(blank, z.number({ error: "Give the amount in paise." }).int("Give the amount in whole paise.").min(0).optional()),
});
export type DisputeInput = z.output<typeof disputeSchema>;

/** POST /bookings/:id/review. */
export const reviewSchema = z.object({
  rating: z.number({ error: "Choose 1 to 5 stars." }).int("Choose 1 to 5 stars.").min(1, "Choose 1 to 5 stars.").max(5, "Choose 1 to 5 stars."),
  text: z.preprocess(blank, z.string({ error: "Write the review as text." }).trim().max(1000, "Use 1,000 characters or fewer.").optional()),
});
export type ReviewInput = z.output<typeof reviewSchema>;

/** POST /admin/bookings/:id/dispute/resolve. */
export const resolveDisputeSchema = z.object({
  ownerKeepsPaise: z.number({ error: "Give the amount in paise." }).int("Give the amount in whole paise.").min(0, "Use 0 or more."),
  note: z.preprocess(blank, z.string().trim().max(500, "Use 500 characters or fewer.").optional()),
});
export type ResolveDisputeInput = z.output<typeof resolveDisputeSchema>;
