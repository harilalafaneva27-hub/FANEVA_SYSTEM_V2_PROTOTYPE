-- Enforce cash-account transfer solvency and pairing inside D1.
-- The Worker writes TRANSFER_OUT before TRANSFER_IN in one atomic D1 batch.
CREATE TRIGGER IF NOT EXISTS trg_financial_transfer_out_sufficient_balance
BEFORE INSERT ON financial_transactions
FOR EACH ROW
WHEN NEW.transaction_type = 'TRANSFER_OUT'
 AND COALESCE((
   SELECT balance_mga FROM financial_account_balances
    WHERE account_id = NEW.account_id AND store_id = NEW.store_id
 ), 0) < NEW.amount_mga
BEGIN
  SELECT RAISE(ABORT, 'FINANCIAL_TRANSFER_INSUFFICIENT_BALANCE');
END;

CREATE TRIGGER IF NOT EXISTS trg_financial_transfer_in_requires_out
BEFORE INSERT ON financial_transactions
FOR EACH ROW
WHEN NEW.transaction_type = 'TRANSFER_IN'
 AND NOT EXISTS (
   SELECT 1 FROM financial_transactions source
    WHERE source.transaction_type = 'TRANSFER_OUT'
      AND source.source_type = 'ACCOUNT_TRANSFER'
      AND source.source_id = NEW.source_id
      AND source.store_id = NEW.store_id
      AND source.account_id <> NEW.account_id
      AND source.amount_mga = NEW.amount_mga
      AND source.status = 'CONFIRMED'
 )
BEGIN
  SELECT RAISE(ABORT, 'FINANCIAL_TRANSFER_OUT_REQUIRED');
END;

CREATE TRIGGER IF NOT EXISTS trg_financial_transfer_pair_immutable
BEFORE UPDATE OF transaction_type, store_id, account_id, amount_mga, source_type, source_id
ON financial_transactions
FOR EACH ROW
WHEN OLD.transaction_type IN ('TRANSFER_IN','TRANSFER_OUT')
BEGIN
  SELECT RAISE(ABORT, 'FINANCIAL_TRANSFER_PAIR_IMMUTABLE');
END;
