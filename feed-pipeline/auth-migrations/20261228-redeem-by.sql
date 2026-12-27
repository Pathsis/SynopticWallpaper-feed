-- Add redeem_by (deadline for first activation of a permanent license).
-- Apply once with:
--   wrangler d1 execute synoptic-auth --file=auth-migrations/20261228-redeem-by.sql --remote
ALTER TABLE activation_codes ADD COLUMN redeem_by INTEGER;
