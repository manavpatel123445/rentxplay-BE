import { type Request, Router } from "express";
import { parseBody, parseQuery } from "../../lib/validate.ts";
import { authOf, requireAdmin, requireAuth } from "../../middlewares/require-auth.ts";
import { resolveDisputeSchema } from "../bookings/tracking.schemas.ts";
import { resolveDispute } from "../bookings/tracking.service.ts";
import { getAdminBooking, listAdminBookings, listAdminDisputes } from "./admin-bookings.service.ts";
import { adminBookingsQuerySchema, adminDisputesQuerySchema, adminItemsQuerySchema, adminReportsQuerySchema, adminUsersQuerySchema, rejectItemSchema } from "./admin.schemas.ts";
import {
  approveItem,
  blockUser,
  listAdminItems,
  listAdminReports,
  listAdminUsers,
  listItemReports,
  rejectItem,
  unblockUser,
} from "./admin.service.ts";

export const adminRouter = Router();

adminRouter.use(...requireAuth, requireAdmin);

adminRouter.get("/items", async (req, res) => {
  res.json(await listAdminItems(parseQuery(adminItemsQuerySchema, req.query)));
});

/** The reports on one listing, newest first: ?reason=&limit=&cursor= → { data, nextCursor }. */
adminRouter.get("/items/:id/reports", async (req: Request<{ id: string }>, res) => {
  res.json(await listItemReports(req.params.id, parseQuery(adminReportsQuerySchema, req.query)));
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

/** Every report, newest first, with its listing and reporter: ?reason=&limit=&cursor=. */
adminRouter.get("/reports", async (req, res) => {
  res.json(await listAdminReports(parseQuery(adminReportsQuerySchema, req.query)));
});

/** Find accounts: ?q= (part of email, name or phone) &status=all|active|blocked &role=user|admin &limit= &cursor=. */
adminRouter.get("/users", async (req, res) => {
  res.json(await listAdminUsers(parseQuery(adminUsersQuerySchema, req.query)));
});

/** Every booking, newest first: ?status=&q= (code, item title or either party's email) &limit=&cursor= → { data, nextCursor }. */
adminRouter.get("/bookings", async (req, res) => {
  res.json(await listAdminBookings(parseQuery(adminBookingsQuerySchema, req.query)));
});

/** One booking with prices, payments, history and any dispute. */
adminRouter.get("/bookings/:id", async (req: Request<{ id: string }>, res) => {
  res.json(await getAdminBooking(req.params.id));
});

/** Disputes, each with its booking: ?status=open (oldest first, the default) | resolved (newest first) &limit=&cursor=. */
adminRouter.get("/disputes", async (req, res) => {
  res.json(await listAdminDisputes(parseQuery(adminDisputesQuerySchema, req.query)));
});

/** Decides a dispute: { ownerKeepsPaise, note? } → { id, status, refundPaise, claimPaise }. */
adminRouter.post("/bookings/:id/dispute/resolve", async (req: Request<{ id: string }>, res) => {
  res.json(await resolveDispute(req.params.id, authOf(req).userId, parseBody(resolveDisputeSchema, req.body)));
});
