-- Canonical expense source plus exactly one linked financial OUTFLOW.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS financial_expenses (
  expense_id TEXT PRIMARY KEY NOT NULL,
  store_id TEXT NOT NULL CHECK (store_id IN ('A1','A2','A3','A4','A5')),
  account_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN (
    'LOYER','ELECTRICITE','EAU','INTERNET_TELEPHONE','TRANSPORT','CARBURANT',
    'SALAIRE','ENTRETIEN_REPARATION','FOURNITURES','FRAIS_BANCAIRES','AUTRES'
  )),
  amount_mga INTEGER NOT NULL CHECK (typeof(amount_mga)='integer' AND amount_mga BETWEEN 1 AND 9007199254740991),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','CHEQUE','VIREMENT','BANK','OTHER')),
  payment_category TEXT NOT NULL CHECK (payment_category IN ('CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','BANK','OTHER')),
  description TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL UNIQUE,
  occurred_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (account_id,store_id) REFERENCES financial_accounts(account_id,store_id),
  FOREIGN KEY (created_by) REFERENCES auth_principals(principal_id),
  CHECK (
    (payment_method IN ('CHEQUE','VIREMENT','BANK') AND payment_category='BANK') OR
    (payment_method=payment_category AND payment_method IN ('CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','OTHER'))
  )
);

CREATE INDEX IF NOT EXISTS idx_financial_expenses_store_time
  ON financial_expenses(store_id,occurred_at,expense_id);

CREATE TRIGGER IF NOT EXISTS trg_financial_expense_account_valid
BEFORE INSERT ON financial_expenses
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM financial_accounts a
   WHERE a.account_id=NEW.account_id AND a.store_id=NEW.store_id
     AND a.account_type=NEW.payment_category AND a.status='ACTIVE'
)
BEGIN
  SELECT RAISE(ABORT,'FINANCIAL_EXPENSE_ACCOUNT_INVALID');
END;

CREATE TRIGGER IF NOT EXISTS trg_financial_expense_ledger_link
BEFORE INSERT ON financial_transactions
FOR EACH ROW
WHEN NEW.transaction_type='EXPENSE'
 AND NOT EXISTS (
  SELECT 1 FROM financial_expenses e
   WHERE e.expense_id=NEW.source_id AND e.store_id=NEW.store_id
     AND e.account_id=NEW.account_id AND e.amount_mga=NEW.amount_mga
     AND e.payment_method=NEW.payment_method AND e.payment_category=NEW.payment_category
     AND e.idempotency_key=NEW.idempotency_key
     AND NEW.source_type='EXPENSE' AND NEW.direction='OUTFLOW'
     AND NEW.status='CONFIRMED'
 )
BEGIN
  SELECT RAISE(ABORT,'FINANCIAL_EXPENSE_SOURCE_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS trg_financial_expense_source_immutable
BEFORE UPDATE ON financial_expenses
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT,'FINANCIAL_EXPENSE_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_financial_expense_source_no_delete
BEFORE DELETE ON financial_expenses
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT,'FINANCIAL_EXPENSE_DELETE_REQUIRES_CONTROLLED_WORKFLOW');
END;
