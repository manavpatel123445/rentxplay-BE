import { type Request, Router } from "express";
import { parseBody, parseQuery } from "../../lib/validate.ts";
import { rateLimit } from "../../middlewares/rate-limit.ts";
import { authOf, requireAuth, requireVerifiedUser } from "../../middlewares/require-auth.ts";
import { cancelBookingSchema, createBookingSchema, myBookingsQuerySchema, rejectBookingSchema } from "./bookings.schemas.ts";
import { approveBooking, cancelBooking, createBooking, getBooking, listMyBookings, rejectBooking } from "./bookings.service.ts";

const HOUR = 3_600_000;
const byUser = (req: Request) => req.auth?.userId ?? null;

/** Requests email an owner each, so they're capped per renter. */
const createLimit = rateLimit({ name: "bookings:create", limit: 20, windowMs: HOUR, key: byUser });
/** Approve, reject and cancel each send an email. */
const actionLimit = rateLimit({ name: "bookings:action", limit: 60, windowMs: HOUR, key: byUser });

export const bookingsRouter = Router();

bookingsRouter.post("/bookings", ...requireAuth, requireVerifiedUser, createLimit, async (req, res) => {
  const { booking, created } = await createBooking(authOf(req).userId, parseBody(createBookingSchema, req.body));
  res.status(created ? 201 : 200).json(booking);
});

bookingsRouter.get("/me/bookings", ...requireAuth, async (req, res) => {
  res.json(await listMyBookings(authOf(req).userId, parseQuery(myBookingsQuerySchema, req.query)));
});

bookingsRouter.get("/bookings/:id", ...requireAuth, async (req: Request<{ id: string }>, res) => {
  res.json(await getBooking(req.params.id, authOf(req).userId));
});

bookingsRouter.post("/bookings/:id/approve", ...requireAuth, actionLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await approveBooking(req.params.id, authOf(req).userId));
});

bookingsRouter.post("/bookings/:id/reject", ...requireAuth, actionLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await rejectBooking(req.params.id, authOf(req).userId, parseBody(rejectBookingSchema, req.body)));
});

bookingsRouter.post("/bookings/:id/cancel", ...requireAuth, actionLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await cancelBooking(req.params.id, authOf(req).userId, parseBody(cancelBookingSchema, req.body)));
});
