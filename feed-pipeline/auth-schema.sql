-- D1 schema for SynopticWallpaper direct-distribution activation.
-- Apply with:
--   wrangler d1 execute synoptic-auth --file=auth-schema.sql --remote

CREATE TABLE IF NOT EXISTS activation_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT 'direct',
  max_devices INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER,
  revoked_at INTEGER,
  email_hash TEXT,
  last_rebind_at INTEGER,
  rebind_count INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at INTEGER NOT NULL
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
