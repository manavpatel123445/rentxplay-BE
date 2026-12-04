import { type Request, Router } from "express";
import { parseBody, parseQuery } from "../../lib/validate.ts";
import { ipKey, quoteLimit, rateLimit, searchLimit } from "../../middlewares/rate-limit.ts";
import { authOf, optionalAuth, requireAuth, requireVerifiedUser } from "../../middlewares/require-auth.ts";
import {
  availabilityQuerySchema,
  createItemBlockSchema,
  createItemSchema,
  meItemsQuerySchema,
  quoteSchema,
  reportItemSchema,
  searchQuerySchema,
  setItemPhotosSchema,
  updateItemSchema,
} from "./items.schemas.ts";
import { getAvailability, getItem, quoteItem, searchItems } from "./items.service.ts";
import {
  createItem,
  createItemBlock,
  deleteItem,
  deleteItemBlock,
  getMyItems,
  listItemBlocks,
  pauseItem,
  reportItem,
  resumeItem,
  setItemPhotos,
  updateItem,
} from "./owner-items.service.ts";

/** Public item browsing, owner listing management, and listing reports. */
export const itemsRouter = Router();

const HOUR_MS = 60 * 60_000;
const FIFTEEN_MINUTES = 15 * 60_000;

const writeItemLimit = rateLimit({
  name: "items:write",
  limit: 60,
  windowMs: FIFTEEN_MINUTES,
  key: (req) => req.auth?.userId ?? null,
});

const reportLimits = [
  rateLimit({ name: "items:report:user", limit: 5, windowMs: HOUR_MS, key: (req) => req.auth?.userId ?? null }),
  rateLimit({ name: "items:report:ip", limit: 20, windowMs: HOUR_MS, key: ipKey }),
];

// ── Owner listings ─────────────────────────────────────────────────────────

itemsRouter.get("/me/items", ...requireAuth, async (req, res) => {
  res.json(await getMyItems(authOf(req).userId, parseQuery(meItemsQuerySchema, req.query)));
});

itemsRouter.post("/items", ...requireAuth, requireVerifiedUser, writeItemLimit, async (req, res) => {
  res.status(201).json(await createItem(authOf(req).userId, parseBody(createItemSchema, req.body)));
});

itemsRouter.patch("/items/:id", ...requireAuth, writeItemLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await updateItem(req.params.id, authOf(req).userId, parseBody(updateItemSchema, req.body)));
});

itemsRouter.put("/items/:id/photos", ...requireAuth, writeItemLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await setItemPhotos(req.params.id, authOf(req).userId, parseBody(setItemPhotosSchema, req.body)));
});

itemsRouter.post("/items/:id/pause", ...requireAuth, writeItemLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await pauseItem(req.params.id, authOf(req).userId));
});

itemsRouter.post("/items/:id/resume", ...requireAuth, writeItemLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await resumeItem(req.params.id, authOf(req).userId));
});

itemsRouter.delete("/items/:id", ...requireAuth, writeItemLimit, async (req: Request<{ id: string }>, res) => {
  await deleteItem(req.params.id, authOf(req).userId);
  res.status(204).end();
});

itemsRouter.get("/items/:id/blocks", ...requireAuth, async (req: Request<{ id: string }>, res) => {
  res.json(await listItemBlocks(req.params.id, authOf(req).userId));
});

itemsRouter.post("/items/:id/blocks", ...requireAuth, writeItemLimit, async (req: Request<{ id: string }>, res) => {
  res.status(201).json(await createItemBlock(req.params.id, authOf(req).userId, parseBody(createItemBlockSchema, req.body)));
});

itemsRouter.delete("/items/:id/blocks/:blockId", ...requireAuth, writeItemLimit, async (req: Request<{ id: string; blockId: string }>, res) => {
  await deleteItemBlock(req.params.id, req.params.blockId, authOf(req).userId);
  res.status(204).end();
});

// ── Public browsing & reporting ────────────────────────────────────────────

itemsRouter.get("/items", ...optionalAuth, searchLimit, async (req, res) => {
  res.json(await searchItems(parseQuery(searchQuerySchema, req.query)));
});

itemsRouter.get("/items/:idOrSlug", async (req, res) => {
  res.json(await getItem(req.params.idOrSlug));
});

itemsRouter.get("/items/:idOrSlug/availability", async (req, res) => {
  res.json(await getAvailability(req.params.idOrSlug, parseQuery(availabilityQuerySchema, req.query)));
});

/** Anyone can price dates; a saved `addressId` (for the delivery radius) needs a logged-in caller. */
itemsRouter.post("/items/:idOrSlug/quote", ...optionalAuth, quoteLimit, async (req: Request<{ idOrSlug: string }>, res) => {
  res.json(await quoteItem(req.params.idOrSlug, parseBody(quoteSchema, req.body), req.auth?.userId));
});

itemsRouter.post("/items/:idOrSlug/reports", ...requireAuth, requireVerifiedUser, ...reportLimits, async (req: Request<{ idOrSlug: string }>, res) => {
  const result = await reportItem(req.params.idOrSlug, authOf(req).userId, parseBody(reportItemSchema, req.body));
  res.status(result.created ? 201 : 200).json(result.report);
});
