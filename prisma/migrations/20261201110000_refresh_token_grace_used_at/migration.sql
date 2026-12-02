-- When a replaced refresh token used its one parallel-refresh grace. Kept apart from revoked_at,
-- so revoked_at always records when the token was really replaced (audits, timelines).
ALTER TABLE "refresh_tokens" ADD COLUMN "grace_used_at" TIMESTAMPTZ(6);
