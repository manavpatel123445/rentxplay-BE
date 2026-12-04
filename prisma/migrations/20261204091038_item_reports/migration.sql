-- CreateEnum
CREATE TYPE "report_reason" AS ENUM ('scam', 'wrong', 'prohibited', 'other');

-- CreateTable
CREATE TABLE "item_reports" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "item_id" UUID NOT NULL,
    "reporter_id" UUID NOT NULL,
    "reason" "report_reason" NOT NULL,
    "details" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "item_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "item_reports_item_id_created_at_idx" ON "item_reports"("item_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "item_reports_item_id_reporter_id_key" ON "item_reports"("item_id", "reporter_id");

-- AddForeignKey
ALTER TABLE "item_reports" ADD CONSTRAINT "item_reports_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item_reports" ADD CONSTRAINT "item_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "item_reports" ADD CONSTRAINT "item_reports_details" CHECK ("details" IS NULL OR char_length("details") <= 500);

-- Locked to the API like every table (see 20261201090000_enable_row_level_security).
ALTER TABLE "item_reports" ENABLE ROW LEVEL SECURITY;
