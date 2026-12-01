PRAGMA foreign_keys = ON;

-- Per-store commercial account. Global customer identity remains in
-- business_customers; no legacy global credit limit is copied into stores.
CREATE TABLE IF NOT EXISTS business_customer_store_accounts (
  customer_id TEXT NOT NULL,
  store_id TEXT NOT NULL CHECK (store_id IN ('A1','A2','A3','A4','A5')),
  credit_limit_mga INTEGER NOT NULL CHECK (
    typeof(credit_limit_mga) = 'integer' AND credit_limit_mga BETWEEN 0 AND 9007199254740991
  ),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (customer_id, store_id),
  FOREIGN KEY (customer_id) REFERENCES business_customers(customer_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_store_accounts_store_status
  ON business_customer_store_accounts(store_id, status, customer_id);

-- NULL store_id rows are historical/unassigned and deliberately excluded.
CREATE VIEW IF NOT EXISTS business_customer_store_balances AS
  SELECT a.customer_id, a.store_id, a.credit_limit_mga, a.status,
         COALESCE(SUM(l.delta_mga), 0) AS current_debt_mga
    FROM business_customer_store_accounts a
    LEFT JOIN business_customer_ledger l
      ON l.customer_id = a.customer_id AND l.store_id = a.store_id
   GROUP BY a.customer_id, a.store_id, a.credit_limit_mga, a.status;
