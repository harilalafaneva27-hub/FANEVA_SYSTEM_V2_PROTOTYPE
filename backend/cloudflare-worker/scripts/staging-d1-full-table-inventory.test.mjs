import test from "node:test";
import assert from "node:assert/strict";
import { TABLES, BUSINESS_TABLES, NON_BUSINESS_TABLES, TARGET_DB_ID, TARGET_DB_NAME, assertReadOnlyCountQuery } from "./staging-d1-full-table-inventory.mjs";

test("inventory is pinned to the protected staging D1", () => {
  assert.equal(TARGET_DB_ID, "db0a27e3-898c-4116-8730-7bd1da0a1a10");
  assert.equal(TARGET_DB_NAME, "faneva-v2-staging-db");
});
test("all 23 expected schema tables are counted exactly once", () => {
  assert.equal(TABLES.length, 23);
  assert.equal(new Set(TABLES).size, TABLES.length);
});
test("business and non-business tables partition the complete table list", () => {
  assert.equal(BUSINESS_TABLES.length + NON_BUSINESS_TABLES.length, TABLES.length);
  assert.deepEqual([...BUSINESS_TABLES, ...NON_BUSINESS_TABLES].sort(), [...TABLES].sort());
});
test("count SQL is restricted to an allowlisted table and SELECT COUNT only", () => {
  assert.doesNotThrow(() => assertReadOnlyCountQuery("SELECT COUNT(*) AS count FROM business_products"));
  assert.doesNotThrow(() => assertReadOnlyCountQuery("SELECT COUNT(*) AS count FROM d1_migrations"));
  for (const sql of [
    "DELETE FROM business_products",
    "SELECT * FROM business_products",
    "SELECT COUNT(*) AS count FROM sqlite_master",
    "SELECT COUNT(*) AS count FROM business_products; DELETE FROM business_products",
  ]) assert.throws(() => assertReadOnlyCountQuery(sql));
});
