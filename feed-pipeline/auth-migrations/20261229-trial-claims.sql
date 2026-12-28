-- How many trials a network has started on a day (a keyed hash of its address; rows are deleted after two days).
-- Apply once with:
--   wrangler d1 execute synoptic-auth --file=auth-migrations/20261229-trial-claims.sql --remote
CREATE TABLE IF NOT EXISTS trial_claims (
  day INTEGER NOT NULL,
  net_hash TEXT NOT NULL,
  claims INTEGER NOT NULL,
  PRIMARY KEY (day, net_hash)
);
