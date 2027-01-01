-- License keys sold through Creem: the device activation Creem knows this key by.
-- Apply once with:
--   wrangler d1 execute synoptic-auth --file=auth-migrations/20270102-creem.sql --remote
ALTER TABLE activation_codes ADD COLUMN creem_instance_id TEXT;
