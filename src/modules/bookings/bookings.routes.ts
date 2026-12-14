import { type Request, Router } from "express";
import { parseBody, parseQuery } from "../../lib/validate.ts";
import { rateLimit } from "../../middlewares/rate-limit.ts";
import { authOf, requireAuth, requireVerifiedUser } from "../../middlewares/require-auth.ts";
import { cancelBookingSchema, createBookingSchema, myBookingsQuerySchema, rejectBookingSchema } from "./bookings.schemas.ts";
import { approveBooking, cancelBooking, createBooking, getBooking, listMyBookings, rejectBooking } from "./bookings.service.ts";
import { disputeSchema, handoverPhotosSchema, handoverUploadSchema, reviewSchema } from "./tracking.schemas.ts";
import { addHandoverPhotos, completeBooking, confirmPickup, confirmReturn, createHandoverUploads, openDispute, reviewBooking } from "./tracking.service.ts";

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

// ── After payment: photos, pickup, return, completion, disputes and reviews ──

/** Signed upload URLs for pickup or return photos: { stage, count, contentTypes, contentLengths }. */
bookingsRouter.post("/bookings/:id/photos/uploads", ...requireAuth, actionLimit, async (req: Request<{ id: string }>, res) => {
  res.status(201).json(await createHandoverUploads(req.params.id, authOf(req).userId, parseBody(handoverUploadSchema, req.body)));
});

/** Records uploaded photos: { stage, keys }. Answers with the booking. */
bookingsRouter.post("/bookings/:id/photos", ...requireAuth, actionLimit, async (req: Request<{ id: string }>, res) => {
  res.status(201).json(await addHandoverPhotos(req.params.id, authOf(req).userId, parseBody(handoverPhotosSchema, req.body)));
});

bookingsRouter.post("/bookings/:id/pickup", ...requireAuth, actionLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await confirmPickup(req.params.id, authOf(req).userId));
});

bookingsRouter.post("/bookings/:id/return", ...requireAuth, actionLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await confirmReturn(req.params.id, authOf(req).userId));
});

bookingsRouter.post("/bookings/:id/complete", ...requireAuth, actionLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await completeBooking(req.params.id, authOf(req).userId));
});

bookingsRouter.post("/bookings/:id/dispute", ...requireAuth, actionLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await openDispute(req.params.id, authOf(req).userId, parseBody(disputeSchema, req.body)));
});

bookingsRouter.post("/bookings/:id/reviews", ...requireAuth, actionLimit, async (req: Request<{ id: string }>, res) => {
  res.status(201).json(await reviewBooking(req.params.id, authOf(req).userId, parseBody(reviewSchema, req.body)));
});
