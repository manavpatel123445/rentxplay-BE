import { z } from "zod";

export const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type AllowedImageType = (typeof ALLOWED_IMAGE_TYPES)[number];

export const PHOTO_EXT: Record<AllowedImageType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const UPLOAD_EXPIRES_SECONDS = 300;

export const itemPhotoUploadSchema = z
  .object({
    count: z
      .number({ error: "Choose 1 to 8 photos." })
      .int("Choose 1 to 8 photos.")
      .min(1, "Ask for at least 1 upload URL.")
      .max(8, "Upload at most 8 photos at once."),
    contentTypes: z
      .array(
        z.enum(ALLOWED_IMAGE_TYPES, {
          error: "Only JPEG, PNG, and WebP images are allowed.",
        }),
        { error: "Provide the image content types." },
      )
      .min(1, "Provide at least 1 image content type.")
      .max(8, "Upload at most 8 photos at once."),
    contentLengths: z
      .array(
        z
          .number({ error: "Give file sizes in bytes." })
          .int("Give file sizes in whole bytes.")
          .min(1, "File cannot be empty.")
          .max(MAX_PHOTO_BYTES, "Each photo must be 5 MB or smaller."),
        { error: "Give each photo's file size in bytes." },
      ),
  })
  .superRefine((input, ctx) => {
    if (input.contentTypes.length !== input.count) {
      ctx.addIssue({ code: "custom", path: ["contentTypes"], message: "Send one content type per photo." });
    }
    // Required: the S3 URL signs each size, so storage refuses a bigger file.
    if (input.contentLengths.length !== input.count) {
      ctx.addIssue({ code: "custom", path: ["contentLengths"], message: "Send one file size per photo." });
    }
  });

export type ItemPhotoUploadInput = z.output<typeof itemPhotoUploadSchema>;
