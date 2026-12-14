import express, { type Request, type RequestHandler, Router } from "express";
import { parseBody } from "../../lib/validate.ts";
import { rateLimit } from "../../middlewares/rate-limit.ts";
import { authOf, requireAuth } from "../../middlewares/require-auth.ts";
import { handleWebhook, startPayment, verifyCheckout, verifyCheckoutSchema } from "./payments.service.ts";

const HOUR = 3_600_000;
const byUser = (req: Request) => req.auth?.userId ?? null;

/** Opening Checkout and confirming it: generous for retries, but each create may call Razorpay. */
const payLimit = rateLimit({ name: "payments:pay", limit: 60, windowMs: HOUR, key: byUser });

/** Mounted with the other API routes: the renter's side of paying. */
export const paymentsRouter = Router();

paymentsRouter.post("/bookings/:id/pay", ...requireAuth, payLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await startPayment(req.params.id, authOf(req).userId));
});

paymentsRouter.post("/bookings/:id/pay/verify", ...requireAuth, payLimit, async (req: Request<{ id: string }>, res) => {
  res.json(await verifyCheckout(req.params.id, authOf(req).userId, parseBody(verifyCheckoutSchema, req.body)));
});

/**
 * Razorpay's webhook. Mounted before express.json (the signature covers the exact bytes sent) and
 * outside the per-IP API limit (every delivery comes from Razorpay's few addresses).
 */
export const razorpayWebhook: RequestHandler[] = [
  express.raw({ type: "*/*", limit: "1mb" }),
  async (req, res) => {
    const body: unknown = req.body;
    const raw = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
    const result = await handleWebhook(raw, req.get("x-razorpay-signature"), req.get("x-razorpay-event-id"));
    res.json({ received: true, duplicate: result.duplicate });
  },
];

export const WEBHOOK_PATH = "/payments/razorpay/webhook";
