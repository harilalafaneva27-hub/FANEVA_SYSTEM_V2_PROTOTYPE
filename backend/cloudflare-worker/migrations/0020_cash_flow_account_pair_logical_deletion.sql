-- Cash Flow Complete: preserve immutable account history while permanently
-- removing accounts from operational use. Never physically delete account rows.
ALTER TABLE financial_accounts ADD COLUMN deleted_at INTEGER;
ALTER TABLE financial_accounts ADD COLUMN deletion_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_financial_accounts_deleted
  ON financial_accounts(store_id, deleted_at, status);
