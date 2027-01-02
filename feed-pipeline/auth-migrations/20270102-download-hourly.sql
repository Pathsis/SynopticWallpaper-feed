-- Download counts per hour instead of per day (the table was empty when replaced).
-- Still only aggregate counts: hour, platform, version, count. No IP, UA, cookie or per-request row.
-- Apply once with:
--   wrangler d1 execute synoptic-auth --file=auth-migrations/20270102-download-hourly.sql --remote
DROP TABLE IF EXISTS download_counts;
CREATE TABLE download_counts (
  hour TEXT NOT NULL,
  platform TEXT NOT NULL,
  version TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, platform, version)
);
