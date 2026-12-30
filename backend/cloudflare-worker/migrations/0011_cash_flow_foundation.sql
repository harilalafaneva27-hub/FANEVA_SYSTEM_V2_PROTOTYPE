PRAGMA foreign_keys = ON;

-- Cash Flow Complete foundation. All amounts are whole MGA integers.
-- Accounts are store-scoped; source business records remain canonical in their
-- existing tables and are linked by source_type/source_id to prevent double counting.
CREATE TABLE IF NOT EXISTS financial_accounts (
  account_id TEXT PRIMARY KEY NOT NULL,
  store_id TEXT NOT NULL CHECK (store_id IN ('A1','A2','A3','A4','A5')),
  account_type TEXT NOT NULL CHECK (account_type IN ('CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','BANK','OTHER')),
  account_name TEXT NOT NULL CHECK (length(trim(account_name)) BETWEEN 1 AND 120),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (account_id, store_id),
  FOREIGN KEY (created_by) REFERENCES auth_principals(principal_id)
);

CREATE INDEX IF NOT EXISTS idx_financial_accounts_store_status
  ON financial_accounts(store_id, status, account_type);

CREATE TABLE IF NOT EXISTS financial_transactions (
  transaction_id TEXT PRIMARY KEY NOT NULL,
  store_id TEXT NOT NULL CHECK (store_id IN ('A1','A2','A3','A4','A5')),
  account_id TEXT NOT NULL,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN (
    'OPENING_BALANCE','SALE_RECEIPT','DEBT_PAYMENT','EXPENSE','SUPPLIER_PAYMENT',
    'TRANSFER_IN','TRANSFER_OUT','CASH_ADJUSTMENT'
  )),
  direction TEXT NOT NULL CHECK (direction IN ('INFLOW','OUTFLOW')),
  amount_mga INTEGER NOT NULL CHECK (
    typeof(amount_mga) = 'integer' AND amount_mga BETWEEN 0 AND 9007199254740991
  ),
  payment_method TEXT NOT NULL CHECK (payment_method IN (
    'CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','CHEQUE','VIREMENT','BANK','OTHER'
  )),
  payment_category TEXT NOT NULL CHECK (payment_category IN (
    'CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','BANK','OTHER'
  )),
  source_type TEXT NOT NULL CHECK (source_type IN (
    'OPENING_BALANCE','SALE','DEBT_PAYMENT','EXPENSE','SUPPLIER_PAYMENT','ACCOUNT_TRANSFER','CASH_ADJUSTMENT'
  )),
  source_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','CANCELLED')),
  occurred_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (account_id, store_id) REFERENCES financial_accounts(account_id, store_id),
  FOREIGN KEY (created_by) REFERENCES auth_principals(principal_id),
  UNIQUE (transaction_type, source_type, source_id),
  CHECK (transaction_type = 'OPENING_BALANCE' OR amount_mga >= 1),
  CHECK (
    (payment_method = 'CHEQUE' AND payment_category = 'BANK') OR
    (payment_method = 'VIREMENT' AND payment_category = 'BANK') OR
    (payment_method = 'BANK' AND payment_category = 'BANK') OR
    (payment_method = 'CASH' AND payment_category = 'CASH') OR
    (payment_method = 'MVOLA' AND payment_category = 'MVOLA') OR
    (payment_method = 'ORANGE_MONEY' AND payment_category = 'ORANGE_MONEY') OR
    (payment_method = 'AIRTEL_MONEY' AND payment_category = 'AIRTEL_MONEY') OR
    (payment_method = 'OTHER' AND payment_category = 'OTHER')
  ),
  CHECK (
    (transaction_type IN ('OPENING_BALANCE','SALE_RECEIPT','DEBT_PAYMENT','TRANSFER_IN','CASH_ADJUSTMENT') AND direction = 'INFLOW')
    OR
    (transaction_type IN ('EXPENSE','SUPPLIER_PAYMENT','TRANSFER_OUT') AND direction = 'OUTFLOW')
  )
);

CREATE INDEX IF NOT EXISTS idx_financial_transactions_store_time
  ON financial_transactions(store_id, occurred_at, transaction_id);
CREATE INDEX IF NOT EXISTS idx_financial_transactions_account_time
  ON financial_transactions(account_id, occurred_at, transaction_id);
CREATE INDEX IF NOT EXISTS idx_financial_transactions_source
  ON financial_transactions(source_type, source_id);

-- Enforce that a transaction's payment channel belongs to its selected account.
CREATE TRIGGER IF NOT EXISTS trg_financial_transaction_account_method_insert
BEFORE INSERT ON financial_transactions
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM financial_accounts a
   WHERE a.account_id = NEW.account_id
     AND a.store_id = NEW.store_id
     AND a.account_type = NEW.payment_category
     AND a.status = 'ACTIVE'
)
BEGIN
  SELECT RAISE(ABORT, 'FINANCIAL_ACCOUNT_METHOD_OR_STATUS_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS trg_financial_transaction_account_method_update
BEFORE UPDATE OF account_id, store_id, payment_category ON financial_transactions
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM financial_accounts a
   WHERE a.account_id = NEW.account_id
     AND a.store_id = NEW.store_id
     AND a.account_type = NEW.payment_category
)
BEGIN
  SELECT RAISE(ABORT, 'FINANCIAL_ACCOUNT_METHOD_INVALID');
END;

-- A balance is derived only from confirmed entries; transfers remain visible
-- as account movements but can be excluded from income/expense reporting.
CREATE VIEW IF NOT EXISTS financial_account_balances AS
SELECT a.account_id, a.store_id, a.account_type, a.account_name, a.status,
       COALESCE(SUM(CASE
         WHEN t.status = 'CONFIRMED' AND t.direction = 'INFLOW' THEN t.amount_mga
         WHEN t.status = 'CONFIRMED' AND t.direction = 'OUTFLOW' THEN -t.amount_mga
         ELSE 0 END), 0) AS balance_mga
  FROM financial_accounts a
  LEFT JOIN financial_transactions t ON t.account_id = a.account_id
 GROUP BY a.account_id, a.store_id, a.account_type, a.account_name, a.status;
