-- Cash Flow Complete: immutable per-account daily closing dossiers.
-- Dates are Madagascar business dates; Worker computes them in Africa/Antananarivo.
CREATE TABLE IF NOT EXISTS financial_daily_sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  store_id TEXT NOT NULL CHECK (store_id IN ('A1','A2','A3','A4','A5')),
  account_id TEXT NOT NULL,
  business_date TEXT NOT NULL CHECK (length(business_date)=10 AND business_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  timezone TEXT NOT NULL DEFAULT 'Africa/Antananarivo' CHECK (timezone='Africa/Antananarivo'),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSING_SUBMITTED','PENDING_ADMIN_VALIDATION','APPROVED','REJECTED')),
  opening_balance_mga INTEGER NOT NULL CHECK (typeof(opening_balance_mga)='integer' AND opening_balance_mga BETWEEN -9007199254740991 AND 9007199254740991),
  expected_balance_mga INTEGER NOT NULL CHECK (typeof(expected_balance_mga)='integer' AND expected_balance_mga BETWEEN -9007199254740991 AND 9007199254740991),
  counted_balance_mga INTEGER CHECK (counted_balance_mga IS NULL OR (typeof(counted_balance_mga)='integer' AND counted_balance_mga BETWEEN -9007199254740991 AND 9007199254740991)),
  difference_mga INTEGER CHECK (difference_mga IS NULL OR (typeof(difference_mga)='integer' AND difference_mga BETWEEN -9007199254740991 AND 9007199254740991)),
  no_movement_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (no_movement_confirmed IN (0,1)),
  closing_reason TEXT NOT NULL DEFAULT '' CHECK (length(closing_reason)<=500),
  correction_reason TEXT NOT NULL DEFAULT '' CHECK (length(correction_reason)<=500),
  submitted_by TEXT, submitted_at INTEGER, validated_by TEXT, validated_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version>=1),
  UNIQUE(account_id,business_date), UNIQUE(session_id,store_id,account_id),
  FOREIGN KEY (account_id,store_id) REFERENCES financial_accounts(account_id,store_id),
  FOREIGN KEY (submitted_by) REFERENCES auth_principals(principal_id),
  FOREIGN KEY (validated_by) REFERENCES auth_principals(principal_id),
  CHECK ((status='OPEN' AND counted_balance_mga IS NULL AND difference_mga IS NULL AND submitted_by IS NULL AND submitted_at IS NULL AND validated_by IS NULL AND validated_at IS NULL)
    OR (status IN ('CLOSING_SUBMITTED','PENDING_ADMIN_VALIDATION','APPROVED','REJECTED') AND counted_balance_mga IS NOT NULL AND difference_mga IS NOT NULL AND submitted_at IS NOT NULL AND submitted_by IS NOT NULL)),
  CHECK (no_movement_confirmed=0 OR (counted_balance_mga IS NOT NULL AND difference_mga=0 AND closing_reason='AUCUN_MOUVEMENT')),
  CHECK (validated_at IS NULL OR validated_by IS NOT NULL)
);
CREATE TRIGGER IF NOT EXISTS trg_financial_daily_requires_active_account
BEFORE INSERT ON financial_daily_sessions
FOR EACH ROW WHEN NOT EXISTS (
  SELECT 1 FROM financial_accounts
   WHERE account_id=NEW.account_id AND store_id=NEW.store_id AND status='ACTIVE'
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_ACCOUNT_NOT_ACTIVE'); END;

CREATE INDEX IF NOT EXISTS idx_financial_daily_sessions_store_date ON financial_daily_sessions(store_id,business_date,status);
CREATE INDEX IF NOT EXISTS idx_financial_daily_sessions_account_date ON financial_daily_sessions(account_id,business_date,status);

CREATE TABLE IF NOT EXISTS financial_daily_session_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('OPENED','CLOSING_SUBMITTED','ADMIN_APPROVED','ADMIN_REJECTED','REOPEN_REQUESTED','REOPEN_APPROVED','REOPEN_REJECTED','CASH_ADJUSTMENT_REQUIRED','CASH_ADJUSTMENT_APPLIED')),
  actor_principal_id TEXT NOT NULL, occurred_at INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
  FOREIGN KEY (session_id) REFERENCES financial_daily_sessions(session_id),
  FOREIGN KEY (actor_principal_id) REFERENCES auth_principals(principal_id)
);
CREATE INDEX IF NOT EXISTS idx_financial_daily_session_events_session_time ON financial_daily_session_events(session_id,occurred_at,event_id);

CREATE TRIGGER IF NOT EXISTS trg_financial_daily_approved_immutable_update
BEFORE UPDATE ON financial_daily_sessions FOR EACH ROW WHEN OLD.status='APPROVED'
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_SESSION_APPROVED_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS trg_financial_daily_approved_immutable_delete
BEFORE DELETE ON financial_daily_sessions FOR EACH ROW WHEN OLD.status='APPROVED'
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_SESSION_APPROVED_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS trg_financial_daily_event_immutable_update
BEFORE UPDATE ON financial_daily_session_events FOR EACH ROW
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_EVENT_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS trg_financial_daily_event_immutable_delete
BEFORE DELETE ON financial_daily_session_events FOR EACH ROW
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_EVENT_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS trg_financial_daily_status_transition
BEFORE UPDATE OF status ON financial_daily_sessions
FOR EACH ROW WHEN NOT (
 (OLD.status='OPEN' AND NEW.status='CLOSING_SUBMITTED') OR
 (OLD.status='CLOSING_SUBMITTED' AND NEW.status='PENDING_ADMIN_VALIDATION') OR
 (OLD.status='PENDING_ADMIN_VALIDATION' AND NEW.status IN ('APPROVED','REJECTED')) OR
 (OLD.status='REJECTED' AND NEW.status='OPEN')
)
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_STATUS_TRANSITION_INVALID'); END;

CREATE TRIGGER IF NOT EXISTS trg_financial_daily_reopen_requires_reason
BEFORE UPDATE OF status ON financial_daily_sessions
FOR EACH ROW WHEN OLD.status='REJECTED' AND NEW.status='OPEN'
 AND length(trim(NEW.correction_reason))=0
BEGIN SELECT RAISE(ABORT,'FINANCIAL_DAILY_CORRECTION_REASON_REQUIRED'); END;
