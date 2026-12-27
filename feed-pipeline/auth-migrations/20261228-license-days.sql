-- Add license_days for activation-time license duration (Afdian 14-day licenses).
-- expires_at stays NULL until first activation, then is set to activation + license_days.
-- Apply once with:
--   wrangler d1 execute synoptic-auth --file=auth-migrations/20261228-license-days.sql --remote
ALTER TABLE activation_codes ADD COLUMN license_days INTEGER;
