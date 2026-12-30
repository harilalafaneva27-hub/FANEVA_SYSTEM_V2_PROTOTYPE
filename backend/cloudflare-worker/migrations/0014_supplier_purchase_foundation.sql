-- Shared supplier master; store-scoped purchase documents and payments.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS business_suppliers (
  supplier_id TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL CHECK(length(trim(display_name)) BETWEEN 1 AND 160),
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','INACTIVE')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(created_by) REFERENCES auth_principals(principal_id)
);
CREATE INDEX IF NOT EXISTS idx_business_suppliers_name ON business_suppliers(display_name);

CREATE TABLE IF NOT EXISTS business_purchases (
  purchase_id TEXT PRIMARY KEY NOT NULL,
  purchase_number TEXT NOT NULL UNIQUE,
  store_id TEXT NOT NULL CHECK(store_id IN ('A1','A2','A3','A4','A5')),
  supplier_id TEXT NOT NULL,
  total_mga INTEGER NOT NULL CHECK(typeof(total_mga)='integer' AND total_mga BETWEEN 1 AND 9007199254740991),
  status TEXT NOT NULL CHECK(status IN ('RECEIVED','CANCELLED')),
  idempotency_key TEXT NOT NULL UNIQUE,
  actor_principal_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(supplier_id) REFERENCES business_suppliers(supplier_id),
  FOREIGN KEY(actor_principal_id) REFERENCES auth_principals(principal_id)
);
CREATE INDEX IF NOT EXISTS idx_business_purchases_store_time ON business_purchases(store_id,created_at);
CREATE INDEX IF NOT EXISTS idx_business_purchases_supplier ON business_purchases(supplier_id,store_id,created_at);

CREATE TABLE IF NOT EXISTS business_purchase_lines (
  purchase_line_id TEXT PRIMARY KEY NOT NULL,
  purchase_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_code_snapshot TEXT NOT NULL,
  product_name_snapshot TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(typeof(quantity)='integer' AND quantity BETWEEN 1 AND 2147483647),
  unit_cost_mga INTEGER NOT NULL CHECK(typeof(unit_cost_mga)='integer' AND unit_cost_mga BETWEEN 0 AND 9007199254740991),
  line_total_mga INTEGER NOT NULL CHECK(typeof(line_total_mga)='integer' AND line_total_mga BETWEEN 0 AND 9007199254740991),
  FOREIGN KEY(purchase_id) REFERENCES business_purchases(purchase_id),
  FOREIGN KEY(product_id) REFERENCES business_products(product_id),
  CHECK(line_total_mga=unit_cost_mga*quantity)
);
CREATE INDEX IF NOT EXISTS idx_business_purchase_lines_purchase ON business_purchase_lines(purchase_id);

CREATE TABLE IF NOT EXISTS business_supplier_payments (
  payment_id TEXT PRIMARY KEY NOT NULL,
  purchase_id TEXT NOT NULL,
  store_id TEXT NOT NULL CHECK(store_id IN ('A1','A2','A3','A4','A5')),
  amount_mga INTEGER NOT NULL CHECK(typeof(amount_mga)='integer' AND amount_mga BETWEEN 1 AND 9007199254740991),
  payment_method TEXT NOT NULL CHECK(payment_method IN ('CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','CHEQUE','VIREMENT','BANK','OTHER')),
  payment_category TEXT NOT NULL CHECK(payment_category IN ('CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','BANK','OTHER')),
  account_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  note TEXT NOT NULL DEFAULT '',
  actor_principal_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(purchase_id) REFERENCES business_purchases(purchase_id),
  FOREIGN KEY(account_id,store_id) REFERENCES financial_accounts(account_id,store_id),
  FOREIGN KEY(actor_principal_id) REFERENCES auth_principals(principal_id),
  CHECK (
    (payment_method IN ('CHEQUE','VIREMENT','BANK') AND payment_category='BANK') OR
    (payment_method=payment_category AND payment_method IN ('CASH','MVOLA','ORANGE_MONEY','AIRTEL_MONEY','OTHER'))
  )
);
CREATE INDEX IF NOT EXISTS idx_business_supplier_payments_purchase ON business_supplier_payments(purchase_id,created_at);

CREATE TRIGGER IF NOT EXISTS trg_supplier_payment_scope
BEFORE INSERT ON business_supplier_payments
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM business_purchases p
   WHERE p.purchase_id=NEW.purchase_id AND p.store_id=NEW.store_id AND p.status='RECEIVED'
)
BEGIN SELECT RAISE(ABORT,'SUPPLIER_PAYMENT_PURCHASE_SCOPE_INVALID'); END;

CREATE TRIGGER IF NOT EXISTS trg_supplier_payment_not_overpay
BEFORE INSERT ON business_supplier_payments
FOR EACH ROW
WHEN NEW.amount_mga > (
  SELECT p.total_mga-COALESCE((SELECT SUM(sp.amount_mga) FROM business_supplier_payments sp
    WHERE sp.purchase_id=p.purchase_id),0)
  FROM business_purchases p WHERE p.purchase_id=NEW.purchase_id
)
BEGIN SELECT RAISE(ABORT,'SUPPLIER_PAYMENT_OVERPAYMENT'); END;

CREATE TRIGGER IF NOT EXISTS trg_supplier_payment_account_valid
BEFORE INSERT ON business_supplier_payments
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM financial_accounts a WHERE a.account_id=NEW.account_id
    AND a.store_id=NEW.store_id AND a.account_type=NEW.payment_category AND a.status='ACTIVE'
)
BEGIN SELECT RAISE(ABORT,'SUPPLIER_PAYMENT_ACCOUNT_INVALID'); END;

CREATE TRIGGER IF NOT EXISTS trg_supplier_payment_ledger_link
BEFORE INSERT ON financial_transactions
FOR EACH ROW
WHEN NEW.transaction_type='SUPPLIER_PAYMENT'
 AND NOT EXISTS (
  SELECT 1 FROM business_supplier_payments sp
   WHERE sp.payment_id=NEW.source_id AND sp.store_id=NEW.store_id
     AND sp.account_id=NEW.account_id AND sp.amount_mga=NEW.amount_mga
     AND sp.payment_method=NEW.payment_method AND sp.payment_category=NEW.payment_category
     AND sp.idempotency_key=NEW.idempotency_key
     AND NEW.source_type='SUPPLIER_PAYMENT' AND NEW.direction='OUTFLOW'
     AND NEW.status='CONFIRMED'
 )
BEGIN SELECT RAISE(ABORT,'SUPPLIER_PAYMENT_SOURCE_REQUIRED'); END;

CREATE TRIGGER IF NOT EXISTS trg_supplier_payment_immutable_update
BEFORE UPDATE ON business_supplier_payments
FOR EACH ROW
BEGIN SELECT RAISE(ABORT,'SUPPLIER_PAYMENT_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS trg_supplier_payment_immutable_delete
BEFORE DELETE ON business_supplier_payments
FOR EACH ROW
BEGIN SELECT RAISE(ABORT,'SUPPLIER_PAYMENT_DELETE_REQUIRES_CONTROLLED_WORKFLOW'); END;

CREATE UNIQUE INDEX IF NOT EXISTS idx_business_purchase_receipt_once
  ON business_stock_movements(reference_id,product_id) WHERE movement_type='RECEIPT';

CREATE TRIGGER IF NOT EXISTS trg_purchase_receipt_matches_line
BEFORE INSERT ON business_stock_movements
FOR EACH ROW
WHEN NEW.movement_type='RECEIPT'
 AND NOT EXISTS (
  SELECT 1 FROM business_purchases p
   JOIN business_purchase_lines l ON l.purchase_id=p.purchase_id
   WHERE p.purchase_id=NEW.reference_id AND p.store_id=NEW.store_id
     AND p.status='RECEIVED' AND l.product_id=NEW.product_id
     AND l.quantity=NEW.quantity_delta AND NEW.quantity_delta>0
 )
BEGIN SELECT RAISE(ABORT,'PURCHASE_RECEIPT_SOURCE_INVALID'); END;

CREATE TRIGGER IF NOT EXISTS trg_purchase_receipt_immutable_update
BEFORE UPDATE ON business_purchases
FOR EACH ROW
BEGIN SELECT RAISE(ABORT,'PURCHASE_UPDATE_REQUIRES_CONTROLLED_WORKFLOW'); END;
CREATE TRIGGER IF NOT EXISTS trg_purchase_receipt_immutable_delete
BEFORE DELETE ON business_purchases
FOR EACH ROW
BEGIN SELECT RAISE(ABORT,'PURCHASE_DELETE_REQUIRES_CONTROLLED_WORKFLOW'); END;
CREATE TRIGGER IF NOT EXISTS trg_purchase_line_immutable_update
BEFORE UPDATE ON business_purchase_lines
FOR EACH ROW
BEGIN SELECT RAISE(ABORT,'PURCHASE_LINE_IMMUTABLE'); END;
CREATE TRIGGER IF NOT EXISTS trg_purchase_line_immutable_delete
BEFORE DELETE ON business_purchase_lines
FOR EACH ROW
BEGIN SELECT RAISE(ABORT,'PURCHASE_LINE_DELETE_REQUIRES_CONTROLLED_WORKFLOW'); END;

CREATE TRIGGER IF NOT EXISTS trg_purchase_supplier_active
BEFORE INSERT ON business_purchases
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM business_suppliers s WHERE s.supplier_id=NEW.supplier_id AND s.status='ACTIVE'
)
BEGIN SELECT RAISE(ABORT,'PURCHASE_SUPPLIER_INACTIVE'); END;

CREATE TRIGGER IF NOT EXISTS trg_purchase_line_product_active
BEFORE INSERT ON business_purchase_lines
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM business_products p WHERE p.product_id=NEW.product_id AND p.is_active=1
)
BEGIN SELECT RAISE(ABORT,'PURCHASE_PRODUCT_INACTIVE'); END;

-- Source schema only: Worker mutation handlers are introduced in the next isolated PR.

CREATE TRIGGER IF NOT EXISTS trg_purchase_receipt_stock_capacity
BEFORE INSERT ON business_stock_movements
FOR EACH ROW
WHEN NEW.movement_type='RECEIPT'
 AND COALESCE((SELECT quantity FROM business_stock
   WHERE store_id=NEW.store_id AND product_id=NEW.product_id),0) > 2147483647-NEW.quantity_delta
BEGIN SELECT RAISE(ABORT,'PURCHASE_RECEIPT_STOCK_OVERFLOW'); END;
