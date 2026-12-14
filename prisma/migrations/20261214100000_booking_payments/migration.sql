-- Booking payments with Razorpay (test mode) and Route transfers to owners (ADR 0004 in the web repo).
-- The payments table holds Razorpay ids and amounts in paise only: never card or bank details.

-- AlterEnum
ALTER TYPE "payment_kind" ADD VALUE 'owner_transfer';
-- AlterEnum
ALTER TYPE "payment_status" ADD VALUE 'reversed';

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "note" TEXT,
ADD COLUMN     "on_hold" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "razorpay_account_id" TEXT,
ADD COLUMN     "razorpay_reversal_id" TEXT,
ADD COLUMN     "razorpay_transfer_id" TEXT,
ADD COLUMN     "released_at" TIMESTAMPTZ(6),
ADD COLUMN     "reversed_paise" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "razorpay_account_id" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "payments_razorpay_transfer_id_key" ON "payments"("razorpay_transfer_id");
-- CreateIndex
CREATE UNIQUE INDEX "payments_razorpay_reversal_id_key" ON "payments"("razorpay_reversal_id");

-- Hand-written: one charge (one Razorpay order) per booking, so a double tap on "Pay" can't open two.
CREATE UNIQUE INDEX "payments_one_charge_per_booking" ON "payments"("booking_id") WHERE "kind" = 'charge';
-- A transfer can't take back more than it sent.
ALTER TABLE "payments" ADD CONSTRAINT "payments_reversed_paise" CHECK ("reversed_paise" >= 0 AND "reversed_paise" <= "amount_paise");
