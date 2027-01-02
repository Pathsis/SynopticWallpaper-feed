-- D1 schema for SynopticWallpaper direct-distribution activation.
-- Apply with:
--   wrangler d1 execute synoptic-auth --file=auth-schema.sql --remote

CREATE TABLE IF NOT EXISTS activation_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT 'direct',
  max_devices INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER,
  license_days INTEGER,
  redeem_by INTEGER,
  revoked_at INTEGER,
  email_hash TEXT,
  last_rebind_at INTEGER,
  rebind_count INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at INTEGER NOT NULL,
  order_id TEXT,
  creem_instance_id TEXT,
  creem_checked_at INTEGER
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  code_id TEXT NOT NULL REFERENCES activation_codes(id),
  device_hash TEXT NOT NULL,
  device_name TEXT,
  bound_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER,
  UNIQUE (code_id, device_hash)
);

CREATE INDEX IF NOT EXISTS idx_devices_code_active
  ON devices (code_id, revoked_at);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_device
  ON refresh_tokens (device_id, revoked_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_activation_codes_order
  ON activation_codes(order_id) WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS afdian_orders (
  out_trade_no TEXT PRIMARY KEY,
  user_id TEXT,
  plan_id TEXT,
  product_type INTEGER,
  sku_id TEXT,
  status TEXT NOT NULL,
  code_id TEXT,
  email_hash TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  message_sent_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_afdian_orders_status
  ON afdian_orders(status);

-- Trials started by a network on a day, for the limit; rows are deleted after two days.
CREATE TABLE IF NOT EXISTS trial_claims (
  day INTEGER NOT NULL,
  net_hash TEXT NOT NULL,
  claims INTEGER NOT NULL,
  PRIMARY KEY (day, net_hash)
);

-- Downloads of the packages at synoptic.page, counted per hour, platform and version only.
CREATE TABLE IF NOT EXISTS download_counts (
  hour TEXT NOT NULL,
  platform TEXT NOT NULL,
  version TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, platform, version)
);
