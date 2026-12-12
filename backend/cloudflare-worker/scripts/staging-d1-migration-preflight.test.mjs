import test from "node:test";
import assert from "node:assert/strict";
import { assertSelectOnly, hasExpectedBaseline } from "./staging-d1-migration-preflight.mjs";

test("accepts SELECT-only audit statements", () => {
  assert.doesNotThrow(() => assertSelectOnly("SELECT COUNT(1) AS n FROM business_customers"));
});

test("rejects writes, schema changes, pragmas, comments and multi-statements", () => {
  for (const sql of [
    "INSERT INTO x VALUES (1)",
    "UPDATE x SET y = 1",
    "DELETE FROM x",
    "ALTER TABLE x ADD COLUMN y TEXT",
    "PRAGMA table_info(x)",
    "SELECT 1; SELECT 2",
    "SELECT 1 -- comment",
    "SELECT /* comment */ 1",
  ]) assert.throws(() => assertSelectOnly(sql), undefined, sql);
});

test("accepts the exact contiguous staging baseline through migration 0009", () => {
  const baseline = [
    "0001_device_registry.sql","0002_owner_bootstrap_sessions.sql",
    "0003_authoritative_business_ledger.sql","0004_auth_credential_hardening.sql",
    "0005_store_attributed_customer_ledger.sql","0006_security_audit_chain.sql",
    "0007_auth_password_hash_iterations.sql","0008_customer_store_accounts.sql",
    "0009_sync_mutation_store_scope.sql",
  ];
  assert.equal(hasExpectedBaseline(baseline), true);
});

test("rejects incomplete, reordered, or already-0010 migration history for the pre-apply gate", () => {
  const baseline = [
    "0001_device_registry.sql","0002_owner_bootstrap_sessions.sql",
    "0003_authoritative_business_ledger.sql","0004_auth_credential_hardening.sql",
    "0005_store_attributed_customer_ledger.sql","0006_security_audit_chain.sql",
    "0007_auth_password_hash_iterations.sql","0008_customer_store_accounts.sql",
    "0009_sync_mutation_store_scope.sql",
  ];
  assert.equal(hasExpectedBaseline(baseline.slice(0, 8)), false);
  assert.equal(hasExpectedBaseline([...baseline].reverse()), false);
  assert.equal(hasExpectedBaseline([...baseline, "0010_admin_device_recovery.sql"]), false);
});
