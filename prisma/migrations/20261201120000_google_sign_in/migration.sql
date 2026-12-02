-- Google sign-in (FR-03): accounts can exist without a password, are linked to Google by its
-- stable user id, and record when the email was proven to belong to the user.
ALTER TABLE "users" ALTER COLUMN "password_hash" DROP NOT NULL;
ALTER TABLE "users" ADD COLUMN "google_sub" TEXT;
ALTER TABLE "users" ADD COLUMN "email_verified_at" TIMESTAMPTZ(6);
CREATE UNIQUE INDEX "users_google_sub_key" ON "users"("google_sub");
