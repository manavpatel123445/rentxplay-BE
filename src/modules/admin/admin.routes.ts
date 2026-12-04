import { type Request, Router } from "express";
import { parseBody, parseQuery } from "../../lib/validate.ts";
import { authOf, requireAdmin, requireAuth } from "../../middlewares/require-auth.ts";
import { adminItemsQuerySchema, rejectItemSchema } from "./admin.schemas.ts";
import { approveItem, blockUser, listAdminItems, rejectItem, unblockUser } from "./admin.service.ts";

export const adminRouter = Router();

adminRouter.use(...requireAuth, requireAdmin);

adminRouter.get("/items", async (req, res) => {
  res.json(await listAdminItems(parseQuery(adminItemsQuerySchema, req.query)));
});

adminRouter.post("/items/:id/approve", async (req: Request<{ id: string }>, res) => {
  res.json(await approveItem(req.params.id));
});

adminRouter.post("/items/:id/reject", async (req: Request<{ id: string }>, res) => {
  const input = parseBody(rejectItemSchema, req.body);
  res.json(await rejectItem(req.params.id, input.reason));
});

adminRouter.post("/users/:id/block", async (req: Request<{ id: string }>, res) => {
  res.json(await blockUser(req.params.id, authOf(req).userId));
});

adminRouter.post("/users/:id/unblock", async (req: Request<{ id: string }>, res) => {
  res.json(await unblockUser(req.params.id));
});
