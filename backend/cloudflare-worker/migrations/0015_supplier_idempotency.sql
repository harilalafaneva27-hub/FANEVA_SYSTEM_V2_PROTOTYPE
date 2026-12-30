-- Add durable idempotency to shared supplier creation.
-- Nullable for compatibility with any pre-existing supplier rows; all new API writes require a key.
ALTER TABLE business_suppliers ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_business_suppliers_idempotency
  ON business_suppliers(idempotency_key) WHERE idempotency_key IS NOT NULL;
