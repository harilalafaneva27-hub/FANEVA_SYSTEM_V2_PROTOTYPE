import test from "node:test";
import assert from "node:assert/strict";
import { assertSelectOnly } from "./staging-d1-migration-preflight.mjs";

test("accepts SELECT-only audit statements", () => {
  assert.doesNotThrow(() => assertSelectOnly("SELECT COUNT(*) AS n FROM business_customers"));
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
