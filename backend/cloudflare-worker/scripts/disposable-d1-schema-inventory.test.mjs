import test from "node:test";
import assert from "node:assert/strict";
import { EXPECTED_MIGRATIONS, EXPECTED_TABLES, migrationDiff, schemaFingerprint } from "./disposable-d1-schema-inventory.mjs";

test("expected migration contract contains migrations 0001 through 0009 in order", () => {
  assert.equal(EXPECTED_MIGRATIONS.length, 9);
  assert.equal(EXPECTED_MIGRATIONS[0], "0001_device_registry.sql");
  assert.equal(EXPECTED_MIGRATIONS[8], "0009_sync_mutation_store_scope.sql");
});

test("migration diff reports missing and unexpected migrations without mutation", () => {
  const actual = EXPECTED_MIGRATIONS.filter(name => !name.startsWith("0008_"));
  actual.push("9999_unexpected.sql");
  const diff = migrationDiff(actual);
  assert.deepEqual(diff.missing, ["0008_customer_store_accounts.sql"]);
  assert.deepEqual(diff.unexpected, ["9999_unexpected.sql"]);
  assert.equal(diff.orderedExactMatch, false);
});

test("exact migration history is accepted", () => {
  assert.deepEqual(migrationDiff(EXPECTED_MIGRATIONS), {
    missing: [], unexpected: [], orderedExactMatch: true,
  });
});

test("schema fingerprint is stable regardless of sqlite_master row order", () => {
  const a = [
    { type: "table", name: "z_table", sql: "CREATE TABLE z_table(id INTEGER)" },
    { type: "index", name: "a_idx", sql: "CREATE INDEX a_idx ON z_table(id)" },
  ];
  const b = [...a].reverse();
  assert.equal(schemaFingerprint(a), schemaFingerprint(b));
  assert.match(schemaFingerprint(a), /^[a-f0-9]{64}$/);
});

test("expected table contract includes customer store accounts", () => {
  assert.ok(EXPECTED_TABLES.includes("business_customer_store_accounts"));
});
