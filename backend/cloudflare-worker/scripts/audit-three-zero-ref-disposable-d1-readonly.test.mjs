import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("./audit-three-zero-ref-disposable-d1-readonly.mjs", import.meta.url), "utf8");

test("pins exactly the three reviewed candidate D1 identities and account", () => {
  assert.ok(source.includes('ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560"'));
  assert.ok(source.includes('["faneva-v2-disposable-20261128-test02", "81760fc4-8540-4bb9-baf6-81c2a7f4237c"]'));
  assert.ok(source.includes('["faneva-v2-disposable-46070296564-1", "0bdd3a3c-aa2b-4bf5-ad54-6f9cb92de467"]'));
  assert.ok(source.includes('["faneva-v2-disposable-46055147554-1", "398245e4-b98b-4348-a5d4-57b67cefda83"]'));
});

test("verifies D1 name and UUID before querying tables", () => {
  assert.ok(source.indexOf('assert.equal(meta.uuid, id') < source.indexOf('const schema = await select'));
  assert.ok(source.indexOf('assert.equal(meta.name, name') < source.indexOf('const schema = await select'));
});

test("enforces SELECT-only SQL and zero-write invariants", () => {
  assert.ok(source.includes("assert.match(normalized, /^SELECT\\\\b/i)"));
  assert.ok(source.includes("Multiple SQL statements forbidden"));
  assert.ok(source.includes("Read-only invariant: rows_written"));
  assert.ok(source.includes("Read-only invariant: changes"));
});

test("reports only aggregates and excludes credential and business row contents", () => {
  assert.ok(source.includes("principalsByStatusAndRole"));
  assert.ok(source.includes("sessions"));
  assert.ok(source.includes("devicesByStatusAndDates"));
  assert.ok(source.includes("bootstrapByStatusAndDates"));
  assert.ok(source.includes("securityEventsByTypeAndOutcome"));
  assert.ok(source.includes("SELECT name,applied_at FROM d1_migrations ORDER BY id"));
  assert.ok(!source.includes("SELECT * FROM auth_principals"));
  assert.ok(!source.includes("SELECT * FROM auth_sessions"));
  assert.ok(!source.includes("SELECT * FROM device_registry"));
  assert.ok(!source.includes("SELECT * FROM owner_bootstrap"));
});

test("contains no deployment or migration commands", () => {
  assert.ok(source.includes("workers_deployed: 0"));
  assert.ok(source.includes("migrationsApplied: 0"));
  assert.ok(!source.includes("wrangler deploy"));
  assert.ok(!source.includes("wrangler d1 migrations apply"));
});
