-- Hand-written: trigram matching for ILIKE '%word%' search (Prisma can't declare extensions).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- AlterTable
ALTER TABLE "items" ALTER COLUMN "area" SET DATA TYPE CITEXT;

-- CreateIndex
CREATE INDEX "item_reports_reporter_id_idx" ON "item_reports"("reporter_id");

-- CreateIndex
CREATE INDEX "items_status_price_1d_paise_id_idx" ON "items"("status", "price_1d_paise", "id");

-- CreateIndex
CREATE INDEX "items_status_created_at_id_idx" ON "items"("status", "created_at" DESC, "id");

-- CreateIndex
CREATE INDEX "items_title_trgm_idx" ON "items" USING GIN ("title" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "items_description_trgm_idx" ON "items" USING GIN ("description" gin_trgm_ops);
