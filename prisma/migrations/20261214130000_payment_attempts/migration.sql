-- Failed Razorpay tries per money movement: refunds and transfers are retried up to a cap, then flagged for support.
ALTER TABLE "payments" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
