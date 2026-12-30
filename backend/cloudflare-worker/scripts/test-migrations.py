#!/usr/bin/env python3
"""Run the D1 migration chain against SQLite and verify critical constraints."""
from pathlib import Path
import hashlib
import json
import sqlite3

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = sorted((ROOT / "migrations").glob("*.sql"))
EXPECTED_MIGRATIONS = [
    "0001_device_registry.sql",
    "0002_owner_bootstrap_sessions.sql",
    "0003_authoritative_business_ledger.sql",
    "0004_auth_credential_hardening.sql",
    "0005_store_attributed_customer_ledger.sql",
    "0006_security_audit_chain.sql",
    "0007_auth_password_hash_iterations.sql",
    "0008_customer_store_accounts.sql",
    "0009_sync_mutation_store_scope.sql",
    "0010_admin_device_recovery.sql",
    "0011_cash_flow_foundation.sql",
    "0012_cash_flow_transfer_guards.sql",
    "0013_cash_flow_expenses.sql",
    "0014_supplier_purchase_foundation.sql",
    "0015_supplier_idempotency.sql",
    "0016_cash_flow_daily_closing.sql",
    "0017_cash_flow_signed_adjustments.sql",
    "0018_cash_flow_opening_confirmation.sql",
    "0019_cash_flow_account_opening_balance.sql",
]
assert [migration.name for migration in MIGRATIONS] == EXPECTED_MIGRATIONS, (
    "Unexpected D1 migration set"
)

db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys = ON")
for migration in MIGRATIONS:
    db.executescript(migration.read_text(encoding="utf-8"))

tables = {
    row[0] for row in db.execute(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')"
    )
}
required = {
    "device_registry", "request_nonces", "owner_bootstrap",
    "auth_principals", "auth_sessions", "auth_store_grants", "auth_login_throttles",
    "sync_mutations", "sync_events", "sync_entity_versions",
    "business_products", "business_customers", "business_stock",
    "business_sales", "business_sale_lines", "business_customer_ledger",
    "business_debt_payments", "business_transfers",
    "business_stock_movements", "business_customer_balances", "business_customer_store_accounts", "business_customer_store_balances",
    "security_audit_head", "security_audit_events", "admin_device_recovery_challenges",
    "financial_accounts", "financial_transactions", "financial_account_balances", "financial_expenses", "business_suppliers", "business_purchases", "business_purchase_lines", "business_supplier_payments", "financial_daily_sessions", "financial_daily_session_events", "financial_daily_reopen_requests", "financial_cash_adjustments", "financial_account_openings", "financial_account_opening_corrections", "financial_account_openings", "financial_account_opening_corrections",
}
assert required <= tables, f"Missing tables/views: {required - tables}"

indexes = {
    row[0] for row in db.execute(
        "SELECT name FROM sqlite_master WHERE type = 'index'"
    )
}
assert "idx_auth_single_active_admin" in indexes
assert "idx_auth_login_throttles_locked" in indexes
assert "idx_auth_sessions_active_expiry" in indexes

columns = {row[1]: row for row in db.execute("PRAGMA table_info(auth_principals)")}
assert "password_hash_iterations" in columns
assert columns["password_hash_iterations"][4] == "310000"

def must_reject(sql, params=()):
    try:
        db.execute(sql, params)
    except sqlite3.IntegrityError:
        return
    raise AssertionError(f"Constraint unexpectedly accepted: {sql}")

assert "idx_customer_ledger_sale_once" in indexes
assert "idx_customer_ledger_payment_once" in indexes
assert "idx_customer_store_accounts_store_status" in indexes
assert "idx_security_audit_actor_time" in indexes
assert "idx_security_audit_target_time" in indexes
assert "idx_admin_device_recovery_single_issued" in indexes
assert "idx_admin_device_recovery_target" in indexes
assert "idx_financial_accounts_store_status" in indexes
assert "idx_financial_transactions_store_time" in indexes
assert "idx_financial_transactions_account_time" in indexes
assert "idx_financial_daily_primary_account_day" in indexes
assert "idx_financial_daily_reopen_pending" in indexes

db.execute(
    """INSERT INTO device_registry
       (device_id, public_key_spki_b64url, key_algorithm, status, key_version, created_at)
       VALUES ('dev_test', 'c3BraQ', 'ECDSA_P256_SHA256', 'ACTIVE', 1, 100)"""
)
db.execute(
    """INSERT INTO owner_bootstrap
       (bootstrap_id, code_sha256_hex, status, issued_at, expires_at,
        failed_attempts, max_attempts, consumed_at, consumed_by_principal_id)
       VALUES ('boot_test', ?, 'CONSUMED', 100, 1900, 0, 5, 101, 'admin_test')""",
    ("a" * 64,),
)
db.execute(
    """INSERT INTO auth_principals
       (principal_id, username_normalized, password_hash, status, created_at,
        created_by_bootstrap_id, role, display_name, password_salt_b64url, password_hash_iterations)
       VALUES ('admin_test', 'admin', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'ACTIVE', 101,
               'boot_test', 'ADMIN', 'Owner', 'AAAAAAAAAAAAAAAAAAAAAA', 100000)"""
)
assert db.execute("SELECT password_hash_iterations FROM auth_principals WHERE principal_id='admin_test'").fetchone()[0] == 100000

# ADMIN device recovery is a separate, single-use challenge bound to an
# existing principal and exact device; it never creates a principal.
db.execute(
    """INSERT INTO admin_device_recovery_challenges
       (recovery_id,code_sha256_hex,principal_id,device_id,status,issued_at,expires_at,failed_attempts)
       VALUES ('recovery_test', ?, 'admin_test', 'dev_test', 'ISSUED', 100, 1000, 0)""",
    ("d" * 64,),
)
must_reject(
    """INSERT INTO admin_device_recovery_challenges
       (recovery_id,code_sha256_hex,principal_id,device_id,status,issued_at,expires_at,failed_attempts)
       VALUES ('recovery_second', ?, 'admin_test', 'dev_test', 'ISSUED', 101, 1001, 0)""",
    ("e" * 64,),
)
must_reject(
    """INSERT INTO admin_device_recovery_challenges
       (recovery_id,code_sha256_hex,principal_id,device_id,status,issued_at,expires_at,failed_attempts)
       VALUES ('recovery_bad_ttl', ?, 'admin_test', 'dev_test', 'ISSUED', 102, 1003, 0)""",
    ("f" * 64,),
)
db.execute(
    "UPDATE admin_device_recovery_challenges SET status='CONSUMED',consumed_at=101 WHERE recovery_id='recovery_test'"
)
assert db.execute(
    "SELECT status,consumed_at FROM admin_device_recovery_challenges WHERE recovery_id='recovery_test'"
).fetchone() == ("CONSUMED", 101)

db.execute(
    """INSERT INTO auth_principals
       (principal_id, username_normalized, password_hash, status, created_at, role, display_name, password_salt_b64url)
       VALUES ('legacy_fixture', 'legacy', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'DISABLED', 102, 'VENDEUR', 'Legacy', 'CCCCCCCCCCCCCCCCCCCCCC')"""
)
assert db.execute("SELECT password_hash_iterations FROM auth_principals WHERE principal_id='legacy_fixture'").fetchone()[0] == 310000

db.execute(
    """INSERT INTO auth_sessions
       (session_id, token_sha256_hex, principal_id, device_id, created_at, expires_at)
       VALUES ('session_test', ?, 'admin_test', 'dev_test', 101, 200)""",
    ("b" * 64,),
)

try:
    db.execute(
        """INSERT INTO auth_principals
           (principal_id, username_normalized, password_hash, status, created_at,
            role, display_name, password_salt_b64url)
           VALUES ('admin_second', 'admin2', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'ACTIVE', 102,
                   'ADMIN', 'Second Admin', 'BBBBBBBBBBBBBBBBBBBBBB')"""
    )
except sqlite3.IntegrityError:
    pass
else:
    raise AssertionError("A second active ADMIN principal was accepted")

def must_reject(sql, params=()):
    try:
        db.execute(sql, params)
    except sqlite3.IntegrityError:
        return
    raise AssertionError(f"Constraint unexpectedly accepted: {sql}")

# Security audit is a separate append-only SHA-256 chain, not the business sync cursor.
zero_hash = "0" * 64
assert db.execute("SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1").fetchone() == (zero_hash, 0)

def audit_hash(event_id, event_type, occurred_at, actor_principal_id, actor_device_id,
               target_device_id, request_id, outcome, metadata_json, previous_hash):
    canonical = json.dumps([
        "FANEVA-SECURITY-AUDIT", 1, event_id, event_type, occurred_at,
        actor_principal_id, actor_device_id, target_device_id, request_id,
        outcome, metadata_json, previous_hash,
    ], separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

event_1_hash = audit_hash(
    "audit_1", "OWNER_BOOTSTRAP_COMPLETED", 101, "admin_test", "dev_test",
    "dev_test", None, "SUCCESS", '{"role":"ADMIN"}', zero_hash,
)
db.execute(
    """INSERT INTO security_audit_events
       (event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,
        outcome,metadata_json,previous_hash,event_hash)
       VALUES ('audit_1','OWNER_BOOTSTRAP_COMPLETED',101,'admin_test','dev_test','dev_test',
               'SUCCESS','{"role":"ADMIN"}',?,?)""",
    (zero_hash, event_1_hash),
)
assert db.execute("SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1").fetchone() == (event_1_hash, 1)
must_reject(
    """INSERT INTO security_audit_events
       (event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,
        outcome,metadata_json,previous_hash,event_hash)
       VALUES ('audit_fork','DEVICE_REVOKED',102,'admin_test','dev_test','dev_test',
               'SUCCESS','{}',?,?)""",
    (zero_hash, "2" * 64),
)
must_reject("UPDATE security_audit_events SET outcome='DENIED' WHERE event_id='audit_1'")
must_reject("DELETE FROM security_audit_events WHERE event_id='audit_1'")
event_2_hash = audit_hash(
    "audit_2", "DEVICE_REVOKED", 102, "admin_test", "dev_test",
    "dev_test", None, "SUCCESS", "{}", event_1_hash,
)
db.execute(
    """INSERT INTO security_audit_events
       (event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,
        outcome,metadata_json,previous_hash,event_hash)
       VALUES ('audit_2','DEVICE_REVOKED',102,'admin_test','dev_test','dev_test',
               'SUCCESS','{}',?,?)""",
    (event_1_hash, event_2_hash),
)
events = db.execute(
    """SELECT sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,
              target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash
       FROM security_audit_events ORDER BY sequence"""
).fetchall()
previous_hash = zero_hash
for expected_sequence, event in enumerate(events, start=1):
    (sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,
     target_device_id,request_id,outcome,metadata_json,stored_previous,stored_hash) = event
    assert sequence == expected_sequence
    assert stored_previous == previous_hash
    expected_hash = audit_hash(event_id,event_type,occurred_at,actor_principal_id,
                               actor_device_id,target_device_id,request_id,outcome,
                               metadata_json,previous_hash)
    assert stored_hash == expected_hash, "Security audit event hash mismatch"
    previous_hash = expected_hash
assert db.execute("SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1").fetchone() == (previous_hash, len(events))

# Append-only audit rows retain their actor/device FK anchors; cleanup must not
# attempt to delete those anchors while immutable audit history references them.
must_reject("DELETE FROM auth_principals WHERE principal_id='admin_test'")
must_reject("DELETE FROM device_registry WHERE device_id='dev_test'")
assert db.execute("SELECT COUNT(*) FROM security_audit_events").fetchone()[0] == 2
assert db.execute("PRAGMA foreign_key_check").fetchall() == []

# Canonical business rows require an authenticated actor and stable server IDs.
db.execute(
    """INSERT INTO business_products
       (product_id, product_code, name, purchase_price_mga, selling_price_mga, created_at, updated_at)
       VALUES ('prd_server_1', 'CODE-1', 'Produit test', 1200, 1800, 100, 100)"""
)
db.execute(
    """INSERT INTO business_customers
       (customer_id, display_name, credit_limit_mga, created_at, updated_at)
       VALUES ('cus_server_1', 'Client test', 50000, 100, 100)"""
)
db.execute(
    """INSERT INTO business_stock (store_id, product_id, quantity, version, updated_at)
       VALUES ('A1', 'prd_server_1', 8, 1, 100)"""
)
db.execute(
    """INSERT INTO business_sales
       (sale_id, sale_number, store_id, customer_id, actor_principal_id, sale_type,
        total_mga, paid_mga, remaining_mga, payment_method, status, created_at)
       VALUES ('sale_server_1', 'VNT-TEST-1', 'A1', 'cus_server_1', 'admin_test',
               'CREDIT', 3600, 1000, 2600, 'CASH', 'COMPLETED', 101)"""
)
db.execute(
    """INSERT INTO business_sale_lines
       (sale_line_id, sale_id, product_id, product_code_snapshot, product_name_snapshot,
        unit_price_mga, quantity, line_total_mga)
       VALUES ('line_1', 'sale_server_1', 'prd_server_1', 'CODE-1', 'Produit test', 1800, 2, 3600)"""
)
db.execute(
    """INSERT INTO business_customer_ledger
       (ledger_entry_id, customer_id, sale_id, entry_type, delta_mga, actor_principal_id, created_at)
       VALUES ('ledger_sale_1', 'cus_server_1', 'sale_server_1', 'CREDIT_SALE', 2600, 'admin_test', 101)"""
)
balance = db.execute(
    "SELECT current_debt_mga FROM business_customer_balances WHERE customer_id = 'cus_server_1'"
).fetchone()[0]
assert balance == 2600, f"Expected server-derived debt 2600, got {balance}"

def must_reject(sql, params=()):
    try:
        db.execute(sql, params)
    except sqlite3.IntegrityError:
        return
    raise AssertionError(f"Constraint unexpectedly accepted: {sql}")

must_reject(
    """INSERT INTO business_stock (store_id, product_id, quantity, version, updated_at)
       VALUES ('A6', 'prd_server_1', 1, 1, 101)"""
)
must_reject(
    """INSERT INTO business_stock (store_id, product_id, quantity, version, updated_at)
       VALUES ('A1', 'prd_server_1', -1, 1, 101)"""
)
must_reject(
    """INSERT INTO business_stock (store_id, product_id, quantity, version, updated_at)
       VALUES ('A2', 'prd_server_1', 1.5, 1, 101)"""
)
must_reject(
    """INSERT INTO business_products
       (product_id, product_code, name, purchase_price_mga, selling_price_mga, created_at, updated_at)
       VALUES ('prd_decimal', 'CODE-D', 'Decimal', 1.5, 10, 100, 100)"""
)
must_reject(
    """INSERT INTO business_products
       (product_id, product_code, name, purchase_price_mga, selling_price_mga, created_at, updated_at)
       VALUES ('prd_negative', 'CODE-N', 'Negative', -1, 10, 100, 100)"""
)
must_reject(
    """INSERT INTO business_sale_lines
       (sale_line_id, sale_id, product_id, product_code_snapshot, product_name_snapshot,
        unit_price_mga, quantity, line_total_mga)
       VALUES ('line_bad', 'sale_server_1', 'prd_server_1', 'CODE-1', 'Produit test', 1800, 2, 3599)"""
)

# Cash Flow foundation: accounts are store-scoped, payment methods are retained,
# and balances are derived from confirmed financial entries only.
db.execute(
    """INSERT INTO financial_accounts
       (account_id,store_id,account_type,account_name,status,created_by,created_at,updated_at)
       VALUES ('fa_bank_a1','A1','BANK','Banque A1','ACTIVE','admin_test',110,110)"""
)
db.execute(
    """INSERT INTO financial_accounts
       (account_id,store_id,account_type,account_name,status,created_by,created_at,updated_at)
       VALUES ('fa_cash_a2','A2','CASH','Caisse A2','ACTIVE','admin_test',110,110)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        description,status,occurred_at,created_by,created_at)
       VALUES ('ft_cheque','A1','fa_bank_a1','DEBT_PAYMENT','INFLOW',1200,
               'CHEQUE','BANK','DEBT_PAYMENT','pay-cheque','idem-ft-cheque',
               'Paiement chèque','CONFIRMED',111,'admin_test',111)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        description,status,occurred_at,created_by,created_at)
       VALUES ('ft_virement','A1','fa_bank_a1','DEBT_PAYMENT','INFLOW',800,
               'VIREMENT','BANK','DEBT_PAYMENT','pay-virement','idem-ft-virement',
               'Paiement virement','CONFIRMED',112,'admin_test',112)"""
)
assert db.execute(
    "SELECT payment_method,payment_category FROM financial_transactions ORDER BY transaction_id"
).fetchall() == [('CHEQUE','BANK'),('VIREMENT','BANK')]
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        description,status,occurred_at,created_by,created_at)
       VALUES ('ft_zero_opening','A2','fa_cash_a2','OPENING_BALANCE','INFLOW',0,
               'CASH','CASH','OPENING_BALANCE','opening-a2','idem-ft-zero-opening',
               'Ouverture initiale à zéro','CONFIRMED',110,'admin_test',110)"""
)
assert db.execute(
    "SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_cash_a2'"
).fetchone()[0] == 0
assert db.execute(
    "SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_bank_a1'"
).fetchone()[0] == 2000
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        occurred_at,created_by,created_at)
       VALUES ('ft_bad_method','A1','fa_bank_a1','SALE_RECEIPT','INFLOW',100,
               'MVOLA','MVOLA','SALE','sale-bad-method','idem-ft-bad-method',
               113,'admin_test',113)"""
)
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        occurred_at,created_by,created_at)
       VALUES ('ft_cross_store','A2','fa_bank_a1','SALE_RECEIPT','INFLOW',100,
               'BANK','BANK','SALE','sale-cross-store','idem-ft-cross-store',
               113,'admin_test',113)"""
)
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        occurred_at,created_by,created_at)
       VALUES ('ft_bad_direction','A1','fa_bank_a1','EXPENSE','INFLOW',100,
               'BANK','BANK','EXPENSE','expense-bad-direction','idem-ft-bad-direction',
               113,'admin_test',113)"""
)

# Cash-account transfers require an in-store source debit before the matching credit.
db.execute(
    """INSERT INTO financial_accounts
       (account_id,store_id,account_type,account_name,status,created_by,created_at,updated_at)
       VALUES ('fa_cash_a1','A1','CASH','Caisse A1','ACTIVE','admin_test',114,114)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        description,status,occurred_at,created_by,created_at)
       VALUES ('ft_transfer_out','A1','fa_bank_a1','TRANSFER_OUT','OUTFLOW',500,
               'BANK','BANK','ACCOUNT_TRANSFER','transfer_test','transfer_test:OUT',
               'Test transfer','CONFIRMED',114,'admin_test',114)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        description,status,occurred_at,created_by,created_at)
       VALUES ('ft_transfer_in','A1','fa_cash_a1','TRANSFER_IN','INFLOW',500,
               'CASH','CASH','ACCOUNT_TRANSFER','transfer_test','transfer_test:IN',
               'Test transfer','CONFIRMED',114,'admin_test',114)"""
)
assert db.execute(
    "SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_bank_a1'"
).fetchone()[0] == 1500
assert db.execute(
    "SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_cash_a1'"
).fetchone()[0] == 500
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        occurred_at,created_by,created_at)
       VALUES ('ft_transfer_overdraw','A1','fa_bank_a1','TRANSFER_OUT','OUTFLOW',1501,
               'BANK','BANK','ACCOUNT_TRANSFER','transfer_overdraw','transfer_overdraw:OUT',
               115,'admin_test',115)"""
)
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        occurred_at,created_by,created_at)
       VALUES ('ft_transfer_unpaired','A1','fa_cash_a1','TRANSFER_IN','INFLOW',100,
               'CASH','CASH','ACCOUNT_TRANSFER','transfer_missing','transfer_missing:IN',
               115,'admin_test',115)"""
)
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        occurred_at,created_by,created_at)
       VALUES ('ft_transfer_same_account','A1','fa_bank_a1','TRANSFER_IN','INFLOW',100,
               'BANK','BANK','ACCOUNT_TRANSFER','transfer_test','transfer_test:IN2',
               115,'admin_test',115)"""
)
# Expense source and its single linked financial OUTFLOW are constrained in D1.
db.execute(
    """INSERT INTO financial_expenses
       (expense_id,store_id,account_id,category,amount_mga,payment_method,payment_category,
        description,idempotency_key,occurred_at,created_by,created_at)
       VALUES ('expense_test','A1','fa_bank_a1','LOYER',200,'CHEQUE','BANK',
               'Rent','expense_test',116,'admin_test',116)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        description,status,occurred_at,created_by,created_at)
       VALUES ('ft_expense_test','A1','fa_bank_a1','EXPENSE','OUTFLOW',200,
               'CHEQUE','BANK','EXPENSE','expense_test','expense_test',
               'Rent','CONFIRMED',116,'admin_test',116)"""
)
assert db.execute(
    "SELECT COUNT(*) FROM financial_transactions WHERE source_type='EXPENSE' AND source_id='expense_test'"
).fetchone()[0] == 1
assert db.execute(
    "SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_bank_a1'"
).fetchone()[0] == 1300
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        description,status,occurred_at,created_by,created_at)
       VALUES ('ft_expense_orphan','A1','fa_bank_a1','EXPENSE','OUTFLOW',50,
               'BANK','BANK','EXPENSE','missing_expense','orphan_expense',
               'Orphan','CONFIRMED',117,'admin_test',117)"""
)
must_reject("UPDATE financial_expenses SET amount_mga=250 WHERE expense_id='expense_test'")
must_reject("DELETE FROM financial_expenses WHERE expense_id='expense_test'")
must_reject(
    """INSERT INTO financial_expenses
       (expense_id,store_id,account_id,category,amount_mga,payment_method,payment_category,
        description,idempotency_key,occurred_at,created_by,created_at)
       VALUES ('expense_bad_method','A1','fa_bank_a1','LOYER',200,'CASH','CASH',
               'Invalid account channel','expense_bad_method',117,'admin_test',117)"""
)

# Shared supplier master; purchases and supplier debt/payments are store-scoped.
db.execute(
    """INSERT INTO business_suppliers
       (supplier_id,display_name,phone,address,notes,status,version,created_by,created_at,updated_at,idempotency_key)
       VALUES ('supplier_test','Fournisseur test','','','','ACTIVE',1,'admin_test',118,118,'supplier-test-idem')"""
)
must_reject(
    """INSERT INTO business_suppliers
       (supplier_id,display_name,phone,address,notes,status,version,created_by,created_at,updated_at,idempotency_key)
       VALUES ('supplier_duplicate','Fournisseur doublon','','','','ACTIVE',1,'admin_test',118,118,'supplier-test-idem')"""
)
db.execute(
    """INSERT INTO business_purchases
       (purchase_id,purchase_number,store_id,supplier_id,total_mga,status,idempotency_key,actor_principal_id,created_at)
       VALUES ('purchase_test','ACH-TEST-1','A1','supplier_test',1000,'RECEIVED','purchase-idem','admin_test',119)"""
)
db.execute(
    """INSERT INTO business_purchase_lines
       (purchase_line_id,purchase_id,product_id,product_code_snapshot,product_name_snapshot,quantity,unit_cost_mga,line_total_mga)
       VALUES ('purchase_line_test','purchase_test','prd_server_1','CODE-1','Produit test',2,500,1000)"""
)
db.execute(
    """INSERT INTO business_stock_movements
       (movement_id,store_id,product_id,movement_type,quantity_delta,reference_id,actor_principal_id,created_at)
       VALUES ('purchase_receipt_test','A1','prd_server_1','RECEIPT',2,'purchase_test','admin_test',119)"""
)
assert db.execute(
    "SELECT COUNT(*) FROM business_stock_movements WHERE movement_type='RECEIPT' AND reference_id='purchase_test'"
).fetchone()[0] == 1
must_reject(
    """INSERT INTO business_stock_movements
       (movement_id,store_id,product_id,movement_type,quantity_delta,reference_id,actor_principal_id,created_at)
       VALUES ('purchase_receipt_duplicate','A1','prd_server_1','RECEIPT',2,'purchase_test','admin_test',120)"""
)
must_reject(
    """INSERT INTO business_stock_movements
       (movement_id,store_id,product_id,movement_type,quantity_delta,reference_id,actor_principal_id,created_at)
       VALUES ('purchase_receipt_wrong_qty','A1','prd_server_1','RECEIPT',3,'purchase_test','admin_test',120)"""
)
db.execute(
    """INSERT INTO business_supplier_payments
       (payment_id,purchase_id,store_id,amount_mga,payment_method,payment_category,account_id,idempotency_key,note,actor_principal_id,created_at)
       VALUES ('supplier_payment_test','purchase_test','A1',400,'CHEQUE','BANK','fa_bank_a1',
               'supplier-payment-idem','Acompte','admin_test',120)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,payment_category,
        source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
       VALUES ('ft_supplier_payment_test','A1','fa_bank_a1','SUPPLIER_PAYMENT','OUTFLOW',400,'CHEQUE','BANK',
               'SUPPLIER_PAYMENT','supplier_payment_test','supplier-payment-idem','Acompte','CONFIRMED',120,'admin_test',120)"""
)
assert db.execute(
    "SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_bank_a1'"
).fetchone()[0] == 900
must_reject(
    """INSERT INTO business_supplier_payments
       (payment_id,purchase_id,store_id,amount_mga,payment_method,payment_category,account_id,idempotency_key,note,actor_principal_id,created_at)
       VALUES ('supplier_payment_overpay','purchase_test','A1',601,'CHEQUE','BANK','fa_bank_a1',
               'supplier-overpay-idem','','admin_test',121)"""
)
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,payment_category,
        source_type,source_id,idempotency_key,status,occurred_at,created_by,created_at)
       VALUES ('ft_supplier_orphan','A1','fa_bank_a1','SUPPLIER_PAYMENT','OUTFLOW',10,'CHEQUE','BANK',
               'SUPPLIER_PAYMENT','missing_supplier_payment','orphan-supplier-idem','CONFIRMED',121,'admin_test',121)"""
)
must_reject("UPDATE business_supplier_payments SET amount_mga=300 WHERE payment_id='supplier_payment_test'")
must_reject("DELETE FROM business_supplier_payments WHERE payment_id='supplier_payment_test'")
must_reject("UPDATE business_purchases SET total_mga=900 WHERE purchase_id='purchase_test'")
must_reject("DELETE FROM business_purchases WHERE purchase_id='purchase_test'")

db.execute("UPDATE business_stock SET quantity=2147483647 WHERE store_id='A1' AND product_id='prd_server_1'")
db.execute(
    """INSERT INTO business_purchases
       (purchase_id,purchase_number,store_id,supplier_id,total_mga,status,idempotency_key,actor_principal_id,created_at)
       VALUES ('purchase_overflow','ACH-TEST-OVERFLOW','A1','supplier_test',500,'RECEIVED','purchase-overflow-idem','admin_test',122)"""
)
db.execute(
    """INSERT INTO business_purchase_lines
       (purchase_line_id,purchase_id,product_id,product_code_snapshot,product_name_snapshot,quantity,unit_cost_mga,line_total_mga)
       VALUES ('purchase_line_overflow','purchase_overflow','prd_server_1','CODE-1','Produit test',1,500,500)"""
)
must_reject(
    """INSERT INTO business_stock_movements
       (movement_id,store_id,product_id,movement_type,quantity_delta,reference_id,actor_principal_id,created_at)
       VALUES ('purchase_receipt_overflow','A1','prd_server_1','RECEIPT',1,'purchase_overflow','admin_test',122)"""
)

# Daily cash closing schema constraints and approved-session immutability.
db.execute(
    """INSERT INTO financial_daily_sessions
       (session_id,store_id,account_id,business_date,timezone,status,opening_balance_mga,
        expected_balance_mga,opening_status,opening_counted_balance_mga,opening_difference_mga,
        opening_confirmed_by,opening_confirmed_at,created_at,updated_at,version)
       VALUES ('daily_a1_20261230','A1','fa_bank_a1','2026-12-30','Africa/Antananarivo',
               'OPEN',900,900,'CONFIRMED',900,0,'admin_test',130,130,130,1)"""
)
must_reject(
    """INSERT INTO financial_daily_sessions
       (session_id,store_id,account_id,business_date,timezone,status,opening_balance_mga,
        expected_balance_mga,created_at,updated_at,version)
       VALUES ('daily_duplicate','A1','fa_bank_a1','2026-12-30','Africa/Antananarivo',
               'OPEN',900,900,130,130,1)"""
)
must_reject(
    """INSERT INTO financial_daily_sessions
       (session_id,store_id,account_id,business_date,timezone,status,opening_balance_mga,
        expected_balance_mga,created_at,updated_at,version)
       VALUES ('daily_cross_store','A2','fa_bank_a1','2026-12-30','Africa/Antananarivo',
               'OPEN',900,900,130,130,1)"""
)
db.execute(
    """UPDATE financial_daily_sessions
       SET status='CLOSING_SUBMITTED',counted_balance_mga=900,difference_mga=0,
           no_movement_confirmed=1,closing_reason='AUCUN_MOUVEMENT',submitted_by='admin_test',
           submitted_at=131,updated_at=131,version=2
       WHERE session_id='daily_a1_20261230' AND status='OPEN' AND version=1"""
)
assert db.execute("SELECT changes()").fetchone()[0] == 1
db.execute(
    """UPDATE financial_daily_sessions
       SET status='PENDING_ADMIN_VALIDATION',updated_at=132,version=3
       WHERE session_id='daily_a1_20261230' AND status='CLOSING_SUBMITTED' AND version=2"""
)
db.execute(
    """UPDATE financial_daily_sessions
       SET status='APPROVED',validated_by='admin_test',validated_at=133,updated_at=133,version=4
       WHERE session_id='daily_a1_20261230' AND status='PENDING_ADMIN_VALIDATION' AND version=3"""
)
must_reject("UPDATE financial_daily_sessions SET counted_balance_mga=901 WHERE session_id='daily_a1_20261230'")
must_reject("DELETE FROM financial_daily_sessions WHERE session_id='daily_a1_20261230'")
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,
        description,status,occurred_at,created_by,created_at)
       VALUES ('blocked_after_close','A1','fa_bank_a1','EXPENSE','OUTFLOW',1,
               'BANK','BANK','EXPENSE','blocked_after_close','blocked_after_close_key',
               'Must be blocked after approved closing','CONFIRMED',
               unixepoch('2026-12-30 12:00:00'),'admin_test',150)"""
)
db.execute(
    """INSERT INTO financial_daily_session_events
       (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
       VALUES ('daily_evt_1','daily_a1_20261230','OPENED','admin_test',130,'{}')"""
)
must_reject("UPDATE financial_daily_session_events SET metadata_json='{}' WHERE event_id='daily_evt_1'")
must_reject("DELETE FROM financial_daily_session_events WHERE event_id='daily_evt_1'")
must_reject(
    """INSERT INTO financial_daily_sessions
       (session_id,store_id,account_id,business_date,timezone,status,opening_balance_mga,
        expected_balance_mga,counted_balance_mga,difference_mga,no_movement_confirmed,
        created_at,updated_at,version)
       VALUES ('daily_bad_no_move','A1','fa_bank_a1','2026-12-31','Africa/Antananarivo',
               'CLOSING_SUBMITTED',900,900,900,0,1,134,134,2)"""
)


# GERANT is the only role allowed to request a reopen.
db.execute(
    """INSERT INTO auth_principals
       (principal_id,username_normalized,password_hash,status,created_at,role,display_name,password_salt_b64url)
       VALUES ('gerant_test','gerant_test','eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
               'ACTIVE',138,'GERANT','Gerant','EEEEEEEEEEEEEEEEEEEEEE')"""
)

# Reopening is a new linked session; the rejected source dossier stays immutable.
db.execute(
    """INSERT INTO financial_daily_sessions
       (session_id,store_id,account_id,business_date,timezone,status,opening_balance_mga,
        expected_balance_mga,opening_status,opening_counted_balance_mga,opening_difference_mga,
        opening_confirmed_by,opening_confirmed_at,created_at,updated_at,version)
       VALUES ('daily_reopen_test','A1','fa_bank_a1','2026-12-31','Africa/Antananarivo',
               'OPEN',900,900,'CONFIRMED',900,0,'admin_test',135,135,135,1)"""
)
db.execute(
    """UPDATE financial_daily_sessions
       SET status='CLOSING_SUBMITTED',counted_balance_mga=900,difference_mga=0,
           submitted_by='admin_test',submitted_at=136,updated_at=136,version=2
       WHERE session_id='daily_reopen_test'"""
)
db.execute(
    """UPDATE financial_daily_sessions
       SET status='PENDING_ADMIN_VALIDATION',updated_at=137,version=3
       WHERE session_id='daily_reopen_test'"""
)
db.execute(
    """UPDATE financial_daily_sessions
       SET status='REJECTED',validated_by='admin_test',validated_at=138,updated_at=138,version=4
       WHERE session_id='daily_reopen_test'"""
)
must_reject(
    "UPDATE financial_daily_sessions SET status='OPEN' WHERE session_id='daily_reopen_test'"
)
must_reject(
    "DELETE FROM financial_daily_sessions WHERE session_id='daily_reopen_test'"
)
db.execute(
    """INSERT INTO financial_daily_reopen_requests
       (request_id,original_session_id,requested_by,reason,status,created_at)
       VALUES ('reopen_req_1','daily_reopen_test','gerant_test','Correction justificative','PENDING',139)"""
)
db.execute(
    """INSERT INTO financial_daily_sessions
       (session_id,store_id,account_id,business_date,timezone,status,opening_balance_mga,
        expected_balance_mga,correction_reason,reopened_from_session_id,opening_status,
        opening_counted_balance_mga,opening_difference_mga,opening_confirmed_by,opening_confirmed_at,
        created_at,updated_at,version)
       VALUES ('daily_reopen_child','A1','fa_bank_a1','2026-12-31','Africa/Antananarivo',
               'OPEN',900,900,'Correction justificative','daily_reopen_test','CONFIRMED',900,0,'gerant_test',135,140,140,1)"""
)
db.execute(
    """UPDATE financial_daily_reopen_requests
       SET status='APPROVED',decided_by='admin_test',decided_at=141,new_session_id='daily_reopen_child'
       WHERE request_id='reopen_req_1'"""
)
must_reject("UPDATE financial_daily_reopen_requests SET reason='changed' WHERE request_id='reopen_req_1'")

# Signed cash adjustments may be INFLOW or OUTFLOW and must match the submitted difference.
db.execute(
    """INSERT INTO financial_daily_sessions
       (session_id,store_id,account_id,business_date,timezone,status,opening_balance_mga,
        expected_balance_mga,counted_balance_mga,difference_mga,submitted_by,submitted_at,
        created_at,updated_at,version)
       VALUES ('daily_adjust_out','A1','fa_bank_a1','2027-01-02','Africa/Antananarivo',
               'CLOSING_SUBMITTED',900,900,750,-150,'admin_test',200,199,200,2)"""
)
balance_before_adjustment = db.execute(
    "SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_bank_a1'"
).fetchone()[0]
db.execute(
    """INSERT INTO financial_cash_adjustments
       (adjustment_id,session_id,adjustment_phase,store_id,account_id,difference_mga,amount_mga,direction,
        reason,expected_session_version,idempotency_key,created_by,created_at)
       VALUES ('adjust_out','daily_adjust_out','CLOSING','A1','fa_bank_a1',-150,150,'OUTFLOW',
               'Ecart de caisse négatif',2,'adjust_out_key','admin_test',201)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,description,
        status,occurred_at,created_by,created_at)
       VALUES ('adjust_out_tx','A1','fa_bank_a1','CASH_ADJUSTMENT','OUTFLOW',150,
               'BANK','BANK','CASH_ADJUSTMENT','adjust_out','adjust_out_key',
               'Correction de caisse','CONFIRMED',unixepoch('2027-01-02 12:00:00'),'admin_test',201)"""
)
db.execute(
    """UPDATE financial_daily_sessions SET expected_balance_mga=750,difference_mga=0,version=3
       WHERE session_id='daily_adjust_out' AND status='CLOSING_SUBMITTED' AND version=2"""
)
assert db.execute("SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_bank_a1'").fetchone()[0] == balance_before_adjustment - 150
must_reject(
    """INSERT INTO financial_cash_adjustments
       (adjustment_id,session_id,store_id,account_id,difference_mga,amount_mga,direction,
        reason,expected_session_version,idempotency_key,created_by,created_at)
       VALUES ('adjust_duplicate','daily_adjust_out','A1','fa_bank_a1',-150,150,'OUTFLOW',
               'Doublon',2,'adjust_duplicate_key','admin_test',202)"""
)
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
        payment_method,payment_category,source_type,source_id,idempotency_key,description,
        status,occurred_at,created_by,created_at)
       VALUES ('adjust_without_source','A1','fa_bank_a1','CASH_ADJUSTMENT','INFLOW',1,
               'BANK','BANK','CASH_ADJUSTMENT','missing_adjustment','missing_adjustment_key',
               'No source row','CONFIRMED',unixepoch('2027-01-02 12:00:00'),'admin_test',203)"""
)


# ADMIN-only initial account opening is immutable; corrections are separate signed ledger entries.
db.execute(
    """INSERT INTO financial_accounts
       (account_id,store_id,account_type,account_name,status,opening_balance_status,
        created_by,created_at,updated_at,version)
       VALUES ('fa_opening_a3','A3','CASH','Opening A3','ACTIVE','PENDING_ADMIN',
               'admin_test',200,200,1)"""
)
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
        payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
       VALUES ('ft_opening_blocked','A3','fa_opening_a3','SALE_RECEIPT','INFLOW',1,'CASH','CASH',
               'SALE','sale_before_open','sale_before_open_key','Blocked','CONFIRMED',201,'admin_test',201)"""
)
db.execute(
    """INSERT INTO financial_account_openings
       (opening_id,account_id,store_id,amount_mga,reason,expected_account_version,
        idempotency_key,created_by,created_at)
       VALUES ('opening_a3','fa_opening_a3','A3',500,'Solde initial vérifié',1,
               'opening_a3_key','admin_test',202)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
        payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
       VALUES ('opening_a3_tx','A3','fa_opening_a3','OPENING_BALANCE','INFLOW',500,'CASH','CASH',
               'OPENING_BALANCE','opening_a3','opening_a3_key','Solde initial','CONFIRMED',202,'admin_test',202)"""
)
db.execute(
    """UPDATE financial_accounts SET opening_balance_status='SET',opening_balance_mga=500,
       opening_balance_reason='Solde initial vérifié',opening_balance_set_by='admin_test',
       opening_balance_set_at=202,version=2 WHERE account_id='fa_opening_a3' AND version=1"""
)
assert db.execute("SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_opening_a3'").fetchone()[0] == 500
must_reject(
    """INSERT INTO financial_account_openings
       (opening_id,account_id,store_id,amount_mga,reason,expected_account_version,
        idempotency_key,created_by,created_at)
       VALUES ('opening_a3_duplicate','fa_opening_a3','A3',600,'Deuxième ouverture',2,
               'opening_a3_duplicate_key','admin_test',203)"""
)
db.execute(
    """INSERT INTO financial_account_opening_corrections
       (correction_id,account_id,store_id,session_id,delta_mga,amount_mga,direction,reason,
        expected_account_version,expected_session_version,idempotency_key,created_by,created_at)
       VALUES ('opening_correction_a3','fa_opening_a3','A3',NULL,-75,75,'OUTFLOW',
               'Rectification du solde initial',2,NULL,'opening_correction_a3_key','admin_test',204)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
        payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
       VALUES ('opening_correction_a3_tx','A3','fa_opening_a3','CASH_ADJUSTMENT','OUTFLOW',75,'CASH','CASH',
               'OPENING_BALANCE','opening_correction_a3','opening_correction_a3_key',
               'Rectification du solde initial','CONFIRMED',204,'admin_test',204)"""
)
db.execute("UPDATE financial_accounts SET version=3 WHERE account_id='fa_opening_a3' AND version=2")
assert db.execute("SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_opening_a3'").fetchone()[0] == 425
must_reject("UPDATE financial_account_openings SET amount_mga=501 WHERE opening_id='opening_a3'")
must_reject("DELETE FROM financial_account_opening_corrections WHERE correction_id='opening_correction_a3'")


# ADMIN-only initial account opening is immutable; corrections are separate signed ledger entries.
db.execute(
    """INSERT INTO financial_accounts
       (account_id,store_id,account_type,account_name,status,opening_balance_status,
        created_by,created_at,updated_at,version)
       VALUES ('fa_opening_a3','A3','CASH','Opening A3','ACTIVE','PENDING_ADMIN',
               'admin_test',200,200,1)"""
)
must_reject(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
        payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
       VALUES ('ft_opening_blocked','A3','fa_opening_a3','SALE_RECEIPT','INFLOW',1,'CASH','CASH',
               'SALE','sale_before_open','sale_before_open_key','Blocked','CONFIRMED',201,'admin_test',201)"""
)
db.execute(
    """INSERT INTO financial_account_openings
       (opening_id,account_id,store_id,amount_mga,reason,expected_account_version,
        idempotency_key,created_by,created_at)
       VALUES ('opening_a3','fa_opening_a3','A3',500,'Solde initial vérifié',1,
               'opening_a3_key','admin_test',202)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
        payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
       VALUES ('opening_a3_tx','A3','fa_opening_a3','OPENING_BALANCE','INFLOW',500,'CASH','CASH',
               'OPENING_BALANCE','opening_a3','opening_a3_key','Solde initial','CONFIRMED',202,'admin_test',202)"""
)
db.execute(
    """UPDATE financial_accounts SET opening_balance_status='SET',opening_balance_mga=500,
       opening_balance_reason='Solde initial vérifié',opening_balance_set_by='admin_test',
       opening_balance_set_at=202,version=2 WHERE account_id='fa_opening_a3' AND version=1"""
)
assert db.execute("SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_opening_a3'").fetchone()[0] == 500
must_reject(
    """INSERT INTO financial_account_openings
       (opening_id,account_id,store_id,amount_mga,reason,expected_account_version,
        idempotency_key,created_by,created_at)
       VALUES ('opening_a3_duplicate','fa_opening_a3','A3',600,'Deuxième ouverture',2,
               'opening_a3_duplicate_key','admin_test',203)"""
)
db.execute(
    """INSERT INTO financial_account_opening_corrections
       (correction_id,account_id,store_id,session_id,delta_mga,amount_mga,direction,reason,
        expected_account_version,expected_session_version,idempotency_key,created_by,created_at)
       VALUES ('opening_correction_a3','fa_opening_a3','A3',NULL,-75,75,'OUTFLOW',
               'Rectification du solde initial',2,NULL,'opening_correction_a3_key','admin_test',204)"""
)
db.execute(
    """INSERT INTO financial_transactions
       (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
        payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
       VALUES ('opening_correction_a3_tx','A3','fa_opening_a3','CASH_ADJUSTMENT','OUTFLOW',75,'CASH','CASH',
               'OPENING_BALANCE','opening_correction_a3','opening_correction_a3_key',
               'Rectification du solde initial','CONFIRMED',204,'admin_test',204)"""
)
db.execute("UPDATE financial_accounts SET version=3 WHERE account_id='fa_opening_a3' AND version=2")
assert db.execute("SELECT balance_mga FROM financial_account_balances WHERE account_id='fa_opening_a3'").fetchone()[0] == 425
must_reject("UPDATE financial_account_openings SET amount_mga=501 WHERE opening_id='opening_a3'")
must_reject("DELETE FROM financial_account_opening_corrections WHERE correction_id='opening_correction_a3'")

# The idempotency ledger is unique per principal + device + caller key.
db.execute(
    """INSERT INTO sync_mutations
       (mutation_id, idempotency_key, principal_id, device_id, request_sha256_hex,
        entity_type, action, status, response_json, created_at)
       VALUES ('mut_1', 'idem-1', 'admin_test', 'dev_test', ?, 'PRODUCT', 'UPSERT',
               'APPLIED', '{"status":"APPLIED"}', 102)""",
    ("c" * 64,),
)
must_reject(
    """INSERT INTO sync_mutations
       (mutation_id, idempotency_key, principal_id, device_id, request_sha256_hex,
        entity_type, action, status, response_json, created_at)
       VALUES ('mut_2', 'idem-1', 'admin_test', 'dev_test', ?, 'PRODUCT', 'UPSERT',
               'APPLIED', '{"status":"APPLIED"}', 103)""",
    ("d" * 64,),
)
# Historical rows remain unscoped and therefore cannot be authorized for readback.
scope_columns = {row[1] for row in db.execute("PRAGMA table_info(sync_mutations)")}
assert "store_scope_json" in scope_columns
assert db.execute("SELECT store_scope_json FROM sync_mutations WHERE mutation_id='mut_1'").fetchone()[0] is None
# A server-derived scope can be set at insert time, but is immutable afterwards.
db.execute(
    """INSERT INTO sync_mutations
       (mutation_id, idempotency_key, principal_id, device_id, request_sha256_hex,
        entity_type, action, status, response_json, store_scope_json, created_at)
       VALUES ('mut_scoped', 'idem-scoped', 'admin_test', 'dev_test', ?, 'TRANSFER', 'CREATE',
               'APPLIED', '{"status":"APPLIED"}', '["A1","A2"]', 104)""",
    ("e" * 64,),
)
assert db.execute("SELECT store_scope_json FROM sync_mutations WHERE mutation_id='mut_scoped'").fetchone()[0] == '["A1","A2"]'
must_reject("UPDATE sync_mutations SET store_scope_json='[\"A1\"]' WHERE mutation_id='mut_scoped'")
must_reject(
    """INSERT INTO sync_mutations
       (mutation_id, idempotency_key, principal_id, device_id, request_sha256_hex,
        entity_type, action, status, response_json, store_scope_json, created_at)
       VALUES ('mut_bad_scope', 'idem-bad-scope', 'admin_test', 'dev_test', ?, 'SALE', 'CREATE',
               'REJECTED', '{}', '{"store":"A1"}', 105)""",
    ("f" * 64,),
)
# Optimistic concurrency: only the expected version may update the canonical row.
updated = db.execute(
    "UPDATE business_products SET version=2 WHERE product_id='prd_server_1' AND version=1"
)
assert updated.rowcount == 1
stale = db.execute(
    "UPDATE business_products SET version=3 WHERE product_id='prd_server_1' AND version=1"
)
assert stale.rowcount == 0
# The event cursor is a monotonic server-owned sequence.
db.execute(
    """INSERT INTO sync_events(event_id, store_id, entity_type, entity_id, event_type, payload_json, created_at)
       VALUES ('evt_1', 'A1', 'PRODUCT', 'prd_server_1', 'UPSERT', '{}', 104)"""
)
db.execute(
    """INSERT INTO sync_events(event_id, store_id, entity_type, entity_id, event_type, payload_json, created_at)
       VALUES ('evt_2', 'A2', 'PRODUCT', 'prd_server_1', 'UPSERT', '{}', 105)"""
)
cursors = [row[0] for row in db.execute("SELECT cursor FROM sync_events ORDER BY cursor")]
assert cursors == sorted(cursors) and len(set(cursors)) == 2

assert db.execute("PRAGMA foreign_key_check").fetchall() == []
print(f"MIGRATIONS_OK count={len(MIGRATIONS)}")
print("BOOTSTRAP_SCHEMA_OK")
print("SECURITY_AUDIT_CHAIN_APPEND_ONLY_OK")
print("SECURITY_AUDIT_FORK_PREVENTION_OK")
print("SINGLE_ACTIVE_ADMIN_CONSTRAINT_OK")
print("BUSINESS_MGA_INTEGER_CONSTRAINTS_OK")
print("BUSINESS_STORE_AND_STOCK_CONSTRAINTS_OK")
print("SERVER_LEDGER_BALANCE_VIEW_OK")
print("CUSTOMER_STORE_ACCOUNT_SCHEMA_OK")
print("IDEMPOTENCY_UNIQUENESS_OK")
print("OPTIMISTIC_VERSION_CONFLICT_OK")
print("SERVER_CURSOR_MONOTONIC_OK")
print("FOREIGN_KEYS_OK")
