import test from "node:test";
import assert from "node:assert/strict";
import { assertSelectOnly, EXPECTED_MIGRATIONS, migrationDiff, schemaFingerprint, TARGET_DB_ID, TARGET_DB_NAME } from "./staging-d1-schema-audit.mjs";

test("targets only the known protected staging database", () => {
  assert.equal(TARGET_DB_ID, "db0a27e3-898c-4116-8730-7bd1da0a1a10");
  assert.equal(TARGET_DB_NAME, "faneva-v2-staging-db");
});

test("expected migration contract contains 0001 through 0009 in order", () => {
  assert.equal(EXPECTED_MIGRATIONS.length, 9);
  assert.match(EXPECTED_MIGRATIONS[8], /^0009_/);
});

test("exact migration history is accepted", () => {
  assert.equal(migrationDiff([...EXPECTED_MIGRATIONS]).orderedExactMatch, true);
});

test("missing and unexpected migrations are reported", () => {
  const diff = migrationDiff(EXPECTED_MIGRATIONS.slice(0, 8).concat("0010_unexpected.sql"));
  assert.deepEqual(diff.missing, ["0009_sync_mutation_store_scope.sql"]);
  assert.deepEqual(diff.unexpected, ["0010_unexpected.sql"]);
  assert.equal(diff.orderedExactMatch, false);
});

test("only one SELECT statement is accepted", () => {
  assert.doesNotThrow(() => assertSelectOnly("SELECT name FROM d1_migrations"));
  assert.throws(() => assertSelectOnly("DELETE FROM auth_sessions"));
  assert.throws(() => assertSelectOnly("SELECT 1; DELETE FROM auth_sessions"));
});

test("schema fingerprint is stable regardless of sqlite_master row order", () => {
  const a = [{ type: "table", name: "a", sql: "CREATE TABLE a(x)" }, { type: "index", name: "b", sql: "CREATE INDEX b ON a(x)" }];
  assert.equal(schemaFingerprint(a), schemaFingerprint([...a].reverse()));
});
