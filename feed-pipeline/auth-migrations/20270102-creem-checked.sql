-- When Creem last said that a key holds (ms). Apply once, before the worker that uses it:
--   wrangler d1 execute synoptic-auth --file=auth-migrations/20270102-creem-checked.sql --remote
ALTER TABLE activation_codes ADD COLUMN creem_checked_at INTEGER;
