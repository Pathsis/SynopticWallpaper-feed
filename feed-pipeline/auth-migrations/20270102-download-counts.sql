-- Aggregate download counts for synoptic.page. No IP, user agent, cookie or per-request row.
-- Apply once with:
--   wrangler d1 execute synoptic-auth --file=auth-migrations/20270102-download-counts.sql --remote
CREATE TABLE IF NOT EXISTS download_counts (
  day TEXT NOT NULL,
  platform TEXT NOT NULL,
  version TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, platform, version)
);
