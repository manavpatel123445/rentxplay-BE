-- Hand-written: lock pending_signups to the API like every other table (see the
-- enable_row_level_security migration). On Supabase, RLS with no policies refuses its Data API,
-- so nobody holding the public key can read or rewrite a pending sign-up's token or password hash.
-- The API connects as the table's owner, which RLS does not apply to.
ALTER TABLE "pending_signups" ENABLE ROW LEVEL SECURITY;
