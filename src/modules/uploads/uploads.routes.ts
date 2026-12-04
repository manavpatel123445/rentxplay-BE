import { Router } from "express";
import { parseBody } from "../../lib/validate.ts";
import { rateLimit } from "../../middlewares/rate-limit.ts";
import { authOf, requireAuth, requireVerifiedUser } from "../../middlewares/require-auth.ts";
import { itemPhotoUploadSchema } from "./uploads.schemas.ts";
import { createItemPhotoUploads } from "./uploads.service.ts";

export const uploadsRouter = Router();

const uploadLimit = rateLimit({
  name: "uploads:item-photos",
  limit: 30,
  windowMs: 15 * 60_000,
  key: (req) => req.auth?.userId ?? null,
});

uploadsRouter.post("/uploads/item-photos", ...requireAuth, requireVerifiedUser, uploadLimit, (req, res) => {
  const input = parseBody(itemPhotoUploadSchema, req.body);
  res.status(201).json(createItemPhotoUploads(authOf(req).userId, input));
});
