-- Cash Flow Complete: signed daily cash adjustments for positive and negative differences.
-- Rebuild the ledger table so CASH_ADJUSTMENT may be either INFLOW or OUTFLOW.
DROP VIEW IF EXISTS financial_account_balances;

CREATE TABLE financial_transactions_v17 (
  transaction_id TEXT PRIMARY KEY NOT NULL,
  store_id TEXT NOT NULL CHECK (store_id IN ('A1','A2','A3','A4','A5')),
  account_id TEXT NOT NULL,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN (
    'OPENING_BALANCE','SALE_RECEIPT','DEBT_PAYMENT','EXPENSE','SUPPLIER_PAYMENT',
    'TRANSFER_IN','TRANSFER_OUT','CASH_ADJUSTMENT'
  )),
  direction TEXT NOT NULL CHECK (direction IN ('INFLOW','OUTFLOW')),
  amount_mga INTEGER NOT NULL CHECK (typeof(amount_mga)='integer' AND amount_mga BETWEEN 0 AND 9007199254740991),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','CHEQUE','VIREMENT','BANK','OTHER')),
  payment_category TEXT NOT NULL CHECK (payment_category IN ('CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','BANK','OTHER')),
  source_type TEXT NOT NULL CHECK (source_type IN ('OPENING_BALANCE','SALE','DEBT_PAYMENT','EXPENSE','SUPPLIER_PAYMENT','ACCOUNT_TRANSFER','CASH_ADJUSTMENT')),
  source_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','CANCELLED')),
  occurred_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (account_id,store_id) REFERENCES financial_accounts(account_id,store_id),
  FOREIGN KEY (created_by) REFERENCES auth_principals(principal_id),
  UNIQUE(transaction_type,source_type,source_id),
  CHECK (transaction_type='OPENING_BALANCE' OR amount_mga>=1),
  CHECK (
    (payment_method IN ('CHEQUE','VIREMENT','BANK') AND payment_category='BANK') OR
    (payment_method=payment_category AND payment_method IN ('CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','OTHER'))
  ),
  CHECK (
    (transaction_type IN ('OPENING_BALANCE','SALE_RECEIPT','DEBT_PAYMENT','TRANSFER_IN') AND direction='INFLOW') OR
    (transaction_type IN ('EXPENSE','SUPPLIER_PAYMENT','TRANSFER_OUT') AND direction='OUTFLOW') OR
    (transaction_type='CASH_ADJUSTMENT' AND direction IN ('INFLOW','OUTFLOW'))
  )
);
INSERT INTO financial_transactions_v17
  (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
   payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
SELECT transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
       payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at
FROM financial_transactions;
DROP TABLE financial_transactions;
ALTER TABLE financial_transactions_v17 RENAME TO financial_transactions;

CREATE INDEX idx_financial_transactions_store_time ON financial_transactions(store_id,occurred_at,transaction_id);
CREATE INDEX idx_financial_transactions_account_time ON financial_transactions(account_id,occurred_at,transaction_id);
CREATE INDEX idx_financial_transactions_source ON financial_transactions(source_type,source_id);

CREATE VIEW financial_account_balances AS
SELECT a.account_id,a.store_id,a.account_type,a.account_name,a.status,
       COALESCE(SUM(CASE
         WHEN t.status='CONFIRMED' AND t.direction='INFLOW' THEN t.amount_mga
         WHEN t.status='CONFIRMED' AND t.direction='OUTFLOW' THEN -t.amount_mga
         ELSE 0 END),0) AS balance_mga
FROM financial_accounts a
LEFT JOIN financial_transactions t ON t.account_id=a.account_id
GROUP BY a.account_id,a.store_id,a.account_type,a.account_name,a.status;

CREATE TRIGGER trg_financial_transaction_account_method_insert
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NOT EXISTS (
  SELECT 1 FROM financial_accounts a WHERE a.account_id=NEW.account_id
    AND a.store_id=NEW.store_id AND a.account_type=NEW.payment_category AND a.status='ACTIVE'
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_METHOD_OR_STATUS_INVALID'); END;
CREATE TRIGGER trg_financial_transaction_account_method_update
BEFORE UPDATE OF account_id,store_id,payment_category ON financial_transactions
FOR EACH ROW WHEN NOT EXISTS (
  SELECT 1 FROM financial_accounts a WHERE a.account_id=NEW.account_id
    AND a.store_id=NEW.store_id AND a.account_type=NEW.payment_category
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_METHOD_INVALID'); END;

CREATE TRIGGER trg_financial_transfer_out_sufficient_balance
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NEW.transaction_type='TRANSFER_OUT'
 AND COALESCE((SELECT balance_mga FROM financial_account_balances
   WHERE account_id=NEW.account_id AND store_id=NEW.store_id),0)<NEW.amount_mga
BEGIN SELECT RAISE(ABORT,'FINANCIAL_TRANSFER_INSUFFICIENT_BALANCE'); END;
CREATE TRIGGER trg_financial_transfer_in_requires_out
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NEW.transaction_type='TRANSFER_IN' AND NOT EXISTS (
  SELECT 1 FROM financial_transactions source
  WHERE source.transaction_type='TRANSFER_OUT' AND source.source_type='ACCOUNT_TRANSFER'
    AND source.source_id=NEW.source_id AND source.store_id=NEW.store_id
    AND source.account_id<>NEW.account_id AND source.amount_mga=NEW.amount_mga
    AND source.status='CONFIRMED'
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_TRANSFER_OUT_REQUIRED'); END;
CREATE TRIGGER trg_financial_transfer_pair_immutable
BEFORE UPDATE OF transaction_type,store_id,account_id,amount_mga,source_type,source_id
ON financial_transactions FOR EACH ROW WHEN OLD.transaction_type IN ('TRANSFER_IN','TRANSFER_OUT')
BEGIN SELECT RAISE(ABORT,'FINANCIAL_TRANSFER_PAIR_IMMUTABLE'); END;

CREATE TABLE IF NOT EXISTS financial_cash_adjustments (
  adjustment_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  store_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  difference_mga INTEGER NOT NULL CHECK (typeof(difference_mga)='integer' AND difference_mga<>0),
  amount_mga INTEGER NOT NULL CHECK (typeof(amount_mga)='integer' AND amount_mga BETWEEN 1 AND 9007199254740991),
  direction TEXT NOT NULL CHECK (direction IN ('INFLOW','OUTFLOW')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
  expected_session_version INTEGER NOT NULL CHECK (expected_session_version>=2),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES financial_daily_sessions(session_id),
  FOREIGN KEY (account_id,store_id) REFERENCES financial_accounts(account_id,store_id),
  FOREIGN KEY (created_by) REFERENCES auth_principals(principal_id),
  CHECK (amount_mga=abs(difference_mga)),
  CHECK (direction=CASE WHEN difference_mga>0 THEN 'INFLOW' ELSE 'OUTFLOW' END)
);
CREATE TRIGGER trg_financial_cash_adjustment_session_guard
BEFORE INSERT ON financial_cash_adjustments
FOR EACH ROW WHEN NOT EXISTS (
  SELECT 1 FROM financial_daily_sessions d
  WHERE d.session_id=NEW.session_id AND d.store_id=NEW.store_id AND d.account_id=NEW.account_id
    AND d.status='CLOSING_SUBMITTED' AND d.version=NEW.expected_session_version
    AND d.difference_mga=NEW.difference_mga AND d.difference_mga<>0
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_CASH_ADJUSTMENT_SESSION_INVALID'); END;
CREATE TRIGGER trg_financial_cash_adjustment_immutable_update
BEFORE UPDATE ON financial_cash_adjustments
FOR EACH ROW BEGIN SELECT RAISE(ABORT,'FINANCIAL_CASH_ADJUSTMENT_IMMUTABLE'); END;
CREATE TRIGGER trg_financial_cash_adjustment_immutable_delete
BEFORE DELETE ON financial_cash_adjustments
FOR EACH ROW BEGIN SELECT RAISE(ABORT,'FINANCIAL_CASH_ADJUSTMENT_IMMUTABLE'); END;

CREATE TRIGGER trg_financial_cash_adjustment_ledger_link
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NEW.transaction_type='CASH_ADJUSTMENT' AND NOT EXISTS (
  SELECT 1 FROM financial_cash_adjustments a
  WHERE a.adjustment_id=NEW.source_id AND a.store_id=NEW.store_id
    AND a.account_id=NEW.account_id AND a.amount_mga=NEW.amount_mga
    AND a.direction=NEW.direction AND a.idempotency_key=NEW.idempotency_key
    AND NEW.source_type='CASH_ADJUSTMENT' AND NEW.status='CONFIRMED'
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_CASH_ADJUSTMENT_SOURCE_REQUIRED'); END;

CREATE TRIGGER trg_financial_expense_ledger_link
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NEW.transaction_type='EXPENSE' AND NOT EXISTS (
  SELECT 1 FROM financial_expenses e
  WHERE e.expense_id=NEW.source_id AND e.store_id=NEW.store_id AND e.account_id=NEW.account_id
    AND e.amount_mga=NEW.amount_mga AND e.payment_method=NEW.payment_method
    AND e.payment_category=NEW.payment_category AND e.idempotency_key=NEW.idempotency_key
    AND NEW.source_type='EXPENSE' AND NEW.direction='OUTFLOW' AND NEW.status='CONFIRMED'
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_EXPENSE_SOURCE_REQUIRED'); END;

CREATE TRIGGER trg_supplier_payment_ledger_link
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NEW.transaction_type='SUPPLIER_PAYMENT' AND NOT EXISTS (
  SELECT 1 FROM business_supplier_payments sp
  WHERE sp.payment_id=NEW.source_id AND sp.store_id=NEW.store_id AND sp.account_id=NEW.account_id
    AND sp.amount_mga=NEW.amount_mga AND sp.payment_method=NEW.payment_method
    AND sp.payment_category=NEW.payment_category AND sp.idempotency_key=NEW.idempotency_key
    AND NEW.source_type='SUPPLIER_PAYMENT' AND NEW.direction='OUTFLOW' AND NEW.status='CONFIRMED'
)
BEGIN SELECT RAISE(ABORT,'SUPPLIER_PAYMENT_SOURCE_REQUIRED'); END;

-- The daily closing adjustment is the only transaction allowed after submission.
CREATE TRIGGER trg_financial_daily_block_ledger_after_close
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NEW.transaction_type<>'CASH_ADJUSTMENT' AND EXISTS (
  SELECT 1 FROM financial_daily_sessions d
  WHERE d.account_id=NEW.account_id AND d.store_id=NEW.store_id
    AND d.business_date=date(NEW.occurred_at,'unixepoch','+3 hours') AND d.status<>'OPEN'
    AND NOT EXISTS (SELECT 1 FROM financial_daily_sessions child WHERE child.reopened_from_session_id=d.session_id)
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_SESSION_CLOSED'); END;
