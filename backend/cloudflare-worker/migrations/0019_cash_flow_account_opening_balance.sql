-- Cash Flow Complete: ADMIN-only immutable initial account opening and explicit corrections.
ALTER TABLE financial_accounts ADD COLUMN opening_balance_status TEXT NOT NULL DEFAULT 'SET'
  CHECK (opening_balance_status IN ('PENDING_ADMIN','SET'));
ALTER TABLE financial_accounts ADD COLUMN opening_balance_mga INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(opening_balance_mga)='integer' AND opening_balance_mga BETWEEN 0 AND 9007199254740991);
ALTER TABLE financial_accounts ADD COLUMN opening_balance_reason TEXT NOT NULL DEFAULT '' CHECK (length(opening_balance_reason)<=500);
ALTER TABLE financial_accounts ADD COLUMN opening_balance_set_by TEXT REFERENCES auth_principals(principal_id);
ALTER TABLE financial_accounts ADD COLUMN opening_balance_set_at INTEGER;

CREATE TABLE IF NOT EXISTS financial_account_openings (
  opening_id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL UNIQUE,
  store_id TEXT NOT NULL,
  amount_mga INTEGER NOT NULL CHECK (typeof(amount_mga)='integer' AND amount_mga BETWEEN 0 AND 9007199254740991),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
  expected_account_version INTEGER NOT NULL CHECK (expected_account_version>=1),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (account_id,store_id) REFERENCES financial_accounts(account_id,store_id),
  FOREIGN KEY (created_by) REFERENCES auth_principals(principal_id)
);
CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_guard
BEFORE INSERT ON financial_account_openings
FOR EACH ROW WHEN NOT EXISTS (
  SELECT 1 FROM financial_accounts a JOIN auth_principals p ON p.principal_id=NEW.created_by
  WHERE a.account_id=NEW.account_id AND a.store_id=NEW.store_id AND a.status='ACTIVE'
    AND a.opening_balance_status='PENDING_ADMIN' AND a.version=NEW.expected_account_version
    AND p.role='ADMIN' AND p.status='ACTIVE'
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_OPENING_ADMIN_OR_VERSION_INVALID'); END;
CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_immutable_update
BEFORE UPDATE ON financial_account_openings
FOR EACH ROW BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_OPENING_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_immutable_delete
BEFORE DELETE ON financial_account_openings
FOR EACH ROW BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_OPENING_IMMUTABLE'); END;

CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_status_guard
BEFORE UPDATE OF opening_balance_status ON financial_accounts
FOR EACH ROW WHEN OLD.opening_balance_status='PENDING_ADMIN' AND NEW.opening_balance_status='SET'
 AND (
   NEW.opening_balance_set_by IS NULL OR NEW.opening_balance_set_at IS NULL OR
   length(trim(NEW.opening_balance_reason))=0 OR
   NOT EXISTS (SELECT 1 FROM financial_account_openings o
     WHERE o.account_id=NEW.account_id AND o.store_id=NEW.store_id
       AND o.amount_mga=NEW.opening_balance_mga AND o.reason=NEW.opening_balance_reason
       AND o.created_by=NEW.opening_balance_set_by)
 )
BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_OPENING_SOURCE_REQUIRED'); END;
CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_status_immutable
BEFORE UPDATE OF opening_balance_status,opening_balance_mga,opening_balance_reason,opening_balance_set_by,opening_balance_set_at
ON financial_accounts
FOR EACH ROW WHEN OLD.opening_balance_status='SET'
BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_OPENING_IMMUTABLE'); END;

CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_ledger_link
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NEW.transaction_type='OPENING_BALANCE' AND NOT EXISTS (
  SELECT 1 FROM financial_account_openings o
  WHERE o.opening_id=NEW.source_id AND o.account_id=NEW.account_id AND o.store_id=NEW.store_id
    AND o.amount_mga=NEW.amount_mga AND o.idempotency_key=NEW.idempotency_key
    AND o.created_by=NEW.created_by AND NEW.source_type='OPENING_BALANCE'
    AND NEW.direction='INFLOW' AND NEW.status='CONFIRMED'
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_OPENING_LEDGER_SOURCE_REQUIRED'); END;

CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_pending_blocks_movements
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NEW.transaction_type<>'OPENING_BALANCE' AND NOT EXISTS (
  SELECT 1 FROM financial_accounts a WHERE a.account_id=NEW.account_id
    AND a.store_id=NEW.store_id AND a.opening_balance_status='SET'
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_OPENING_NOT_SET'); END;

CREATE TABLE IF NOT EXISTS financial_account_opening_corrections (
  correction_id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  session_id TEXT,
  delta_mga INTEGER NOT NULL CHECK (typeof(delta_mga)='integer' AND delta_mga<>0),
  amount_mga INTEGER NOT NULL CHECK (typeof(amount_mga)='integer' AND amount_mga BETWEEN 1 AND 9007199254740991),
  direction TEXT NOT NULL CHECK (direction IN ('INFLOW','OUTFLOW')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
  expected_account_version INTEGER NOT NULL CHECK (expected_account_version>=2),
  expected_session_version INTEGER,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (account_id,store_id) REFERENCES financial_accounts(account_id,store_id),
  FOREIGN KEY (session_id) REFERENCES financial_daily_sessions(session_id),
  FOREIGN KEY (created_by) REFERENCES auth_principals(principal_id),
  CHECK (amount_mga=abs(delta_mga)),
  CHECK (direction=CASE WHEN delta_mga>0 THEN 'INFLOW' ELSE 'OUTFLOW' END),
  CHECK ((session_id IS NULL AND expected_session_version IS NULL) OR
         (session_id IS NOT NULL AND expected_session_version IS NOT NULL AND expected_session_version>=1))
);
CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_correction_guard
BEFORE INSERT ON financial_account_opening_corrections
FOR EACH ROW WHEN NOT EXISTS (
  SELECT 1 FROM financial_accounts a JOIN auth_principals p ON p.principal_id=NEW.created_by
  WHERE a.account_id=NEW.account_id AND a.store_id=NEW.store_id AND a.status='ACTIVE'
    AND a.opening_balance_status='SET' AND a.version=NEW.expected_account_version
    AND p.role='ADMIN' AND p.status='ACTIVE'
) OR (
  NEW.session_id IS NULL AND EXISTS (
    SELECT 1 FROM financial_daily_sessions d WHERE d.account_id=NEW.account_id AND d.store_id=NEW.store_id
      AND d.business_date=date(NEW.created_at,'unixepoch','+3 hours')
  )
) OR (
  NEW.session_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM financial_daily_sessions d WHERE d.session_id=NEW.session_id
      AND d.account_id=NEW.account_id AND d.store_id=NEW.store_id
      AND d.business_date=date(NEW.created_at,'unixepoch','+3 hours')
      AND d.status='OPEN' AND d.opening_status='CONFIRMED' AND d.version=NEW.expected_session_version
  )
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_OPENING_CORRECTION_SCOPE_INVALID'); END;
CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_correction_immutable_update
BEFORE UPDATE ON financial_account_opening_corrections
FOR EACH ROW BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_OPENING_CORRECTION_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_correction_immutable_delete
BEFORE DELETE ON financial_account_opening_corrections
FOR EACH ROW BEGIN SELECT RAISE(ABORT,'FINANCIAL_ACCOUNT_OPENING_CORRECTION_IMMUTABLE'); END;

DROP TRIGGER IF EXISTS trg_financial_cash_adjustment_ledger_link;
CREATE TRIGGER trg_financial_cash_adjustment_ledger_link
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NEW.transaction_type='CASH_ADJUSTMENT' AND NOT (
  (NEW.source_type='CASH_ADJUSTMENT' AND EXISTS (
    SELECT 1 FROM financial_cash_adjustments a
    WHERE a.adjustment_id=NEW.source_id AND a.store_id=NEW.store_id
      AND a.account_id=NEW.account_id AND a.amount_mga=NEW.amount_mga
      AND a.direction=NEW.direction AND a.idempotency_key=NEW.idempotency_key
      AND NEW.created_by=a.created_by AND NEW.status='CONFIRMED'
  )) OR
  (NEW.source_type='OPENING_BALANCE' AND EXISTS (
    SELECT 1 FROM financial_account_opening_corrections c
    WHERE c.correction_id=NEW.source_id AND c.store_id=NEW.store_id
      AND c.account_id=NEW.account_id AND c.amount_mga=NEW.amount_mga
      AND c.direction=NEW.direction AND c.idempotency_key=NEW.idempotency_key
      AND NEW.created_by=c.created_by AND NEW.status='CONFIRMED'
  ))
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_CASH_ADJUSTMENT_SOURCE_REQUIRED'); END;

CREATE TRIGGER IF NOT EXISTS trg_financial_account_opening_correction_session_balance
AFTER INSERT ON financial_account_opening_corrections
FOR EACH ROW WHEN NEW.session_id IS NOT NULL
BEGIN
  UPDATE financial_daily_sessions SET expected_balance_mga=expected_balance_mga+NEW.delta_mga,
    updated_at=NEW.created_at,version=version+1
  WHERE session_id=NEW.session_id AND status='OPEN' AND opening_status='CONFIRMED'
    AND version=NEW.expected_session_version;
END;
