import { test } from "node:test";
import assert from "node:assert/strict";
import { validateProductionIdentity, assertExactProductionMigrations, EXPECTED_MIGRATIONS } from "./production-readonly-preflight.mjs";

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
