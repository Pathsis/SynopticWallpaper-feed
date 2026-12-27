-- Migration for existing synoptic-auth D1 databases (before Afdian automation).
-- Apply once with:
--   wrangler d1 execute synoptic-auth --file=auth-migrations/20261228-afdian-orders.sql --remote
ALTER TABLE activation_codes ADD COLUMN order_id TEXT;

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
