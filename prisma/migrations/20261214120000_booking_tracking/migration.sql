-- Booking tracking: reminder emails are recorded once per booking and kind (pickup_tomorrow,
-- return_24h, return_2h, overdue), so two sweeps running at once can't send one twice.
-- CreateTable
CREATE TABLE "booking_reminders" (
    "booking_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "sent_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "booking_reminders_pkey" PRIMARY KEY ("booking_id","kind")
);

-- AddForeignKey
ALTER TABLE "booking_reminders" ADD CONSTRAINT "booking_reminders_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Hand-written: lock the table to the API like every other (see enable_row_level_security).
ALTER TABLE "booking_reminders" ENABLE ROW LEVEL SECURITY;
