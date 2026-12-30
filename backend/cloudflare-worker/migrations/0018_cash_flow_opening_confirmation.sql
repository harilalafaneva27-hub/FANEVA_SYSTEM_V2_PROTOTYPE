-- Cash Flow Complete: GERANT opening confirmation and ADMIN discrepancy workflow.
ALTER TABLE financial_daily_sessions ADD COLUMN opening_status TEXT NOT NULL DEFAULT 'PENDING_GERANT_CONFIRMATION'
  CHECK (opening_status IN ('PENDING_GERANT_CONFIRMATION','PENDING_ADMIN_VALIDATION','PENDING_CASH_ADJUSTMENT','CONFIRMED','REJECTED'));
ALTER TABLE financial_daily_sessions ADD COLUMN opening_counted_balance_mga INTEGER
  CHECK (opening_counted_balance_mga IS NULL OR (typeof(opening_counted_balance_mga)='integer' AND opening_counted_balance_mga BETWEEN 0 AND 9007199254740991));
ALTER TABLE financial_daily_sessions ADD COLUMN opening_difference_mga INTEGER
  CHECK (opening_difference_mga IS NULL OR (typeof(opening_difference_mga)='integer' AND opening_difference_mga BETWEEN -9007199254740991 AND 9007199254740991));
ALTER TABLE financial_daily_sessions ADD COLUMN opening_confirmed_by TEXT REFERENCES auth_principals(principal_id);
ALTER TABLE financial_daily_sessions ADD COLUMN opening_confirmed_at INTEGER;
ALTER TABLE financial_daily_sessions ADD COLUMN opening_validated_by TEXT REFERENCES auth_principals(principal_id);
ALTER TABLE financial_daily_sessions ADD COLUMN opening_validated_at INTEGER;
ALTER TABLE financial_daily_sessions ADD COLUMN opening_rejection_reason TEXT NOT NULL DEFAULT '' CHECK (length(opening_rejection_reason)<=500);

CREATE TRIGGER IF NOT EXISTS trg_financial_daily_opening_confirmation_guard
BEFORE UPDATE OF opening_status ON financial_daily_sessions
FOR EACH ROW WHEN NOT (
  (OLD.opening_status='PENDING_GERANT_CONFIRMATION' AND NEW.opening_status IN ('CONFIRMED','PENDING_ADMIN_VALIDATION')) OR
  (OLD.opening_status='PENDING_ADMIN_VALIDATION' AND NEW.opening_status IN ('PENDING_CASH_ADJUSTMENT','REJECTED')) OR
  (OLD.opening_status='PENDING_CASH_ADJUSTMENT' AND NEW.opening_status='CONFIRMED') OR
  (OLD.opening_status='REJECTED' AND NEW.opening_status IN ('CONFIRMED','PENDING_ADMIN_VALIDATION'))
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_OPENING_TRANSITION_INVALID'); END;

CREATE TRIGGER IF NOT EXISTS trg_financial_daily_opening_gerant_submission
BEFORE UPDATE OF opening_status ON financial_daily_sessions
FOR EACH ROW WHEN NEW.opening_status IN ('CONFIRMED','PENDING_ADMIN_VALIDATION')
 AND OLD.opening_status IN ('PENDING_GERANT_CONFIRMATION','REJECTED')
 AND (
   NEW.opening_confirmed_by IS NULL OR
   NOT EXISTS (SELECT 1 FROM auth_principals p WHERE p.principal_id=NEW.opening_confirmed_by
     AND p.role='GERANT' AND p.status='ACTIVE') OR
   NEW.opening_counted_balance_mga IS NULL OR NEW.opening_difference_mga IS NULL OR
   (NEW.opening_status='CONFIRMED' AND NEW.opening_difference_mga<>0) OR
   (NEW.opening_status='PENDING_ADMIN_VALIDATION' AND NEW.opening_difference_mga=0)
 )
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_OPENING_GERANT_CONFIRMATION_INVALID'); END;

CREATE TRIGGER IF NOT EXISTS trg_financial_daily_opening_admin_decision
BEFORE UPDATE OF opening_status ON financial_daily_sessions
FOR EACH ROW WHEN NEW.opening_status IN ('PENDING_CASH_ADJUSTMENT','REJECTED')
 AND (
   NEW.opening_validated_by IS NULL OR
   NOT EXISTS (SELECT 1 FROM auth_principals p WHERE p.principal_id=NEW.opening_validated_by
     AND p.role='ADMIN' AND p.status='ACTIVE') OR
   NEW.opening_validated_at IS NULL OR
   (NEW.opening_status='PENDING_CASH_ADJUSTMENT' AND NEW.opening_difference_mga=0) OR
   (NEW.opening_status='REJECTED' AND length(trim(NEW.opening_rejection_reason))=0)
 )
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_OPENING_ADMIN_DECISION_INVALID'); END;

-- Permit one distinct opening adjustment and one distinct closing adjustment per session.
DROP TRIGGER IF EXISTS trg_financial_cash_adjustment_session_guard;
DROP TRIGGER IF EXISTS trg_financial_cash_adjustment_immutable_update;
DROP TRIGGER IF EXISTS trg_financial_cash_adjustment_immutable_delete;
DROP TRIGGER IF EXISTS trg_financial_cash_adjustment_ledger_link;
CREATE TABLE financial_cash_adjustments_v18 (
  adjustment_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  adjustment_phase TEXT NOT NULL CHECK (adjustment_phase IN ('OPENING','CLOSING')),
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
  UNIQUE(session_id,adjustment_phase),
  CHECK (amount_mga=abs(difference_mga)),
  CHECK (direction=CASE WHEN difference_mga>0 THEN 'INFLOW' ELSE 'OUTFLOW' END)
);
INSERT INTO financial_cash_adjustments_v18
  (adjustment_id,session_id,adjustment_phase,store_id,account_id,difference_mga,amount_mga,
   direction,reason,expected_session_version,idempotency_key,created_by,created_at)
SELECT adjustment_id,session_id,'CLOSING',store_id,account_id,difference_mga,amount_mga,
       direction,reason,expected_session_version,idempotency_key,created_by,created_at
FROM financial_cash_adjustments;
DROP TABLE financial_cash_adjustments;
ALTER TABLE financial_cash_adjustments_v18 RENAME TO financial_cash_adjustments;

CREATE TRIGGER trg_financial_cash_adjustment_session_guard
BEFORE INSERT ON financial_cash_adjustments
FOR EACH ROW WHEN NOT (
  (NEW.adjustment_phase='CLOSING' AND EXISTS (
    SELECT 1 FROM financial_daily_sessions d
    WHERE d.session_id=NEW.session_id AND d.store_id=NEW.store_id AND d.account_id=NEW.account_id
      AND d.status='CLOSING_SUBMITTED' AND d.version=NEW.expected_session_version
      AND d.difference_mga=NEW.difference_mga AND d.difference_mga<>0
  )) OR
  (NEW.adjustment_phase='OPENING' AND EXISTS (
    SELECT 1 FROM financial_daily_sessions d
    WHERE d.session_id=NEW.session_id AND d.store_id=NEW.store_id AND d.account_id=NEW.account_id
      AND d.status='OPEN' AND d.opening_status='PENDING_CASH_ADJUSTMENT'
      AND d.version=NEW.expected_session_version
      AND d.opening_difference_mga=NEW.difference_mga AND d.opening_difference_mga<>0
  ))
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_CASH_ADJUSTMENT_SESSION_INVALID'); END;

CREATE TRIGGER trg_financial_cash_adjustment_admin_only
BEFORE INSERT ON financial_cash_adjustments
FOR EACH ROW WHEN NOT EXISTS (
  SELECT 1 FROM auth_principals p WHERE p.principal_id=NEW.created_by
    AND p.role='ADMIN' AND p.status='ACTIVE'
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_CASH_ADJUSTMENT_ADMIN_REQUIRED'); END;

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
    AND NEW.created_by=a.created_by
    AND NEW.source_type='CASH_ADJUSTMENT' AND NEW.status='CONFIRMED'
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_CASH_ADJUSTMENT_SOURCE_REQUIRED'); END;

DROP TRIGGER IF EXISTS trg_financial_daily_block_ledger_after_close;
CREATE TRIGGER trg_financial_daily_block_ledger_after_close
BEFORE INSERT ON financial_transactions
FOR EACH ROW WHEN NEW.transaction_type<>'CASH_ADJUSTMENT' AND EXISTS (
  SELECT 1 FROM financial_daily_sessions d
  WHERE d.account_id=NEW.account_id AND d.store_id=NEW.store_id
    AND d.business_date=date(NEW.occurred_at,'unixepoch','+3 hours')
    AND (d.status<>'OPEN' OR d.opening_status<>'CONFIRMED')
    AND NOT EXISTS (SELECT 1 FROM financial_daily_sessions child WHERE child.reopened_from_session_id=d.session_id)
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_SESSION_CLOSED_OR_OPENING_UNCONFIRMED'); END;

CREATE TRIGGER IF NOT EXISTS trg_financial_daily_opening_adjustment_admin_confirmation
BEFORE UPDATE OF opening_status ON financial_daily_sessions
FOR EACH ROW WHEN OLD.opening_status='PENDING_CASH_ADJUSTMENT' AND NEW.opening_status='CONFIRMED'
 AND (NEW.opening_difference_mga<>0 OR NEW.opening_validated_by IS NULL OR NEW.opening_validated_at IS NULL
   OR NOT EXISTS (SELECT 1 FROM auth_principals p WHERE p.principal_id=NEW.opening_validated_by
     AND p.role='ADMIN' AND p.status='ACTIVE'))
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_OPENING_ADJUSTMENT_ADMIN_REQUIRED'); END;
