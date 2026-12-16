-- Refunds Razorpay reported as failed (refund.failed): each new round is a new refund with its own
-- idempotency key and receipt, since Razorpay replays a reused key and rejects a reused receipt.
ALTER TABLE "payments" ADD COLUMN "refund_round" INTEGER NOT NULL DEFAULT 0;
