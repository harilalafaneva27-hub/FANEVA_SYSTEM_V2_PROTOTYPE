import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const script = await readFile(new URL("./audit-disposable-46154399479-readonly.mjs", import.meta.url), "utf8");

test("read-only disposable audit expects the complete reviewed migration history through 0010", () => {
  for (const migration of [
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
  ]) {
    assert.ok(script.includes(`"${migration}"`), `Missing expected migration: ${migration}`);
  }
  assert.match(script, /reviewed 0001-0010 set/);
});

test("migration 0008 table, index and view are verified in sqlite_master", () => {
  for (const object of [
    "business_customer_store_accounts",
    "idx_customer_store_accounts_store_status",
    "business_customer_store_balances",
  ]) {
    assert.ok(script.includes(`name: "${object}"`), `Missing schema-object verification: ${object}`);
  }
  assert.match(script, /READ_ONLY_AUDIT_MIGRATION_0008_SCHEMA=PASS/);
});


test("migration 0009 immutable store-scope trigger is verified in sqlite_master", () => {
  assert.ok(script.includes('name: "trg_sync_mutations_store_scope_immutable"'));
  assert.match(script, /READ_ONLY_AUDIT_MIGRATION_0009_SCHEMA=PASS/);
});

test("migration 0010 admin-device-recovery table and indexes are verified in sqlite_master", () => {
  for (const object of [
    "admin_device_recovery_challenges",
    "idx_admin_device_recovery_single_issued",
    "idx_admin_device_recovery_target",
  ]) {
    assert.ok(script.includes(`name: "${object}"`), `Missing schema-object verification: ${object}`);
  }
  assert.match(script, /READ_ONLY_AUDIT_MIGRATION_0010_SCHEMA=PASS/);
});

test("audit SQL gate permits only SELECT and foreign_key_check PRAGMA", () => {
  assert.match(script, /\^\(\?:SELECT\\b\|PRAGMA\\s\+foreign_key_check\\b\)/);
  assert.match(script, /Read-only audit rejected a non-SELECT statement/);
  assert.match(script, /Read-only audit rejected multiple SQL statements/);
});


test("audit is pinned to the currently approved disposable D1 identity", () => {
  assert.ok(script.includes('const DATABASE_NAME = "faneva-v2-disposable-47779880941-1";'));
  assert.ok(script.includes('const DATABASE_ID = "60017657-0fd2-43c7-89d4-cad3be6ebaec";'));
  assert.ok(!script.includes('faneva-v2-disposable-46154399479-1'));
  assert.ok(!script.includes('6ea4e62c-d611-4217-a198-bb88d276b1e9'));
});
