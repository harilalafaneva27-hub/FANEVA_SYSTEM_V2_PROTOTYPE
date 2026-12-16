import { test } from "node:test";
import assert from "node:assert/strict";
import { validateProductionIdentity, assertExactProductionMigrations, assertSelectOnly, assertProductionWorkerBindings, assertProductionRuntimeResponses, EXPECTED_MIGRATIONS } from "./production-readonly-preflight.mjs";

const accountId = "b348dbb1c44604771fe12727de99b560";
const validId = "11111111-2222-4333-8444-555555555555";

test("Production preflight accepts only the expected Cloudflare account and a separate UUID", () => {
  assert.doesNotThrow(() => validateProductionIdentity({ accountId, databaseId: validId }));
  assert.throws(() => validateProductionIdentity({ accountId: "00000000000000000000000000000000", databaseId: validId }));
  assert.throws(() => validateProductionIdentity({ accountId, databaseId: "60017657-0fd2-43c7-89d4-cad3be6ebaec" }));
  assert.throws(() => validateProductionIdentity({ accountId, databaseId: "db0a27e3-898c-4116-8730-7bd1da0a1a10" }));
  assert.throws(() => validateProductionIdentity({ accountId, databaseId: "REPLACE_WITH_VERIFIED_PRODUCTION_DATABASE_ID" }));
});

test("Production preflight requires the exact ordered migration baseline 0001-0010", () => {
  assert.doesNotThrow(() => assertExactProductionMigrations(EXPECTED_MIGRATIONS));
  assert.doesNotThrow(() => assertExactProductionMigrations(EXPECTED_MIGRATIONS.map(name => name + ".sql")));
  assert.throws(() => assertExactProductionMigrations(EXPECTED_MIGRATIONS.slice(0, 9)));
  assert.throws(() => assertExactProductionMigrations([...EXPECTED_MIGRATIONS, "0011_unreviewed"]));
});


test("Production D1 preflight permits SELECT only and rejects every mutation or multi-statement query", () => {
  assert.doesNotThrow(() => assertSelectOnly("SELECT name FROM d1_migrations ORDER BY name"));
  assert.doesNotThrow(() => assertSelectOnly(" SELECT name FROM d1_migrations; "));
  for (const sql of [
    "INSERT INTO t VALUES (1)",
    "UPDATE t SET x=1",
    "DELETE FROM t",
    "DROP TABLE t",
    "ALTER TABLE t ADD COLUMN x TEXT",
    "PRAGMA table_info(t)",
    "SELECT 1; DELETE FROM t",
    "SELECT 1 -- comment",
  ]) {
    assert.throws(() => assertSelectOnly(sql), undefined, sql);
  }
});


test("Production Worker must bind the exact Production D1 and stay in maintenance mode", () => {
  const databaseId = "11111111-2222-4333-8444-555555555555";
  const bindings = [
    { type: "d1", name: "DB", id: databaseId },
    { type: "plain_text", name: "FANEVA_ENVIRONMENT", text: "production" },
    { type: "plain_text", name: "FANEVA_PRODUCTION_MAINTENANCE_MODE", text: "true" },
  ];
  assert.doesNotThrow(() => assertProductionWorkerBindings(bindings, databaseId));
  assert.throws(() => assertProductionWorkerBindings(bindings, "99999999-2222-4333-8444-555555555555"));
  assert.throws(() => assertProductionWorkerBindings(bindings.map(binding =>
    binding.name === "FANEVA_ENVIRONMENT" ? { ...binding, text: "staging" } : binding), databaseId));
  assert.throws(() => assertProductionWorkerBindings(bindings.map(binding =>
    binding.name === "FANEVA_PRODUCTION_MAINTENANCE_MODE" ? { ...binding, text: "false" } : binding), databaseId));
});

test("Production runtime health and readiness must prove correct identity and maintenance mode", () => {
  const health = {
    ok: true,
    service: "faneva-v2-production",
    environment: "production",
    maintenanceMode: true,
  };
  const ready = {
    ok: true,
    service: "faneva-v2-production",
    environment: "production",
    database: "ready",
    migrations: "verified",
    maintenanceMode: true,
  };
  assert.doesNotThrow(() => assertProductionRuntimeResponses(health, ready));
  assert.throws(() => assertProductionRuntimeResponses({ ...health, maintenanceMode: false }, ready));
  assert.throws(() => assertProductionRuntimeResponses(health, { ...ready, database: "not_ready" }));
  assert.throws(() => assertProductionRuntimeResponses(health, { ...ready, environment: "staging" }));
});
