import { type Request, Router } from "express";
import { parseBody, parseQuery } from "../../lib/validate.ts";
import { quoteLimit, searchLimit } from "../../middlewares/rate-limit.ts";
import { optionalAuth } from "../../middlewares/require-auth.ts";
import { availabilityQuerySchema, quoteSchema, searchQuerySchema } from "./items.schemas.ts";
import { getAvailability, getItem, quoteItem, searchItems } from "./items.service.ts";

/** Public item browsing. `:idOrSlug` takes the item's UUID or its slug. */
export const itemsRouter = Router();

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
