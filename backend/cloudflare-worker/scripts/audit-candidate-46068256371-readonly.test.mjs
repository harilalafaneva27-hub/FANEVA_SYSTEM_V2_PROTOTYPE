import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("./audit-candidate-46068256371-readonly.mjs", import.meta.url), "utf8");

test("pins the exact disposable database and approved account", () => {
  assert.ok(source.includes('APPROVED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560"'));
  assert.ok(source.includes('APPROVED_DATABASE_NAME = "faneva-v2-disposable-46068256371-1"'));
  assert.ok(source.includes('APPROVED_DATABASE_ID = "35bc65fb-2574-4d45-a9e2-0a197b8c9fd3"'));
  assert.ok(source.includes("assert.equal(ACCOUNT_ID, APPROVED_ACCOUNT_ID"));
});

test("verifies exact D1 identity before querying SQLite", () => {
  const metadata = source.indexOf("const db = await request(");
  const uuid = source.indexOf("assert.equal(db.uuid, APPROVED_DATABASE_ID");
  const name = source.indexOf("assert.equal(db.name, APPROVED_DATABASE_NAME");
  const schema = source.indexOf("const schema = await select(");
  assert.ok(metadata >= 0 && uuid > metadata && name > uuid && schema > name);
});

test("allows SELECT only and rejects mutation, stateful commands and multi-statements", () => {
  assert.ok(source.includes("assert.match(normalized, /^SELECT\\b/i"));
  assert.ok(source.includes("Multiple SQL statements are forbidden"));
  assert.ok(source.includes("Mutating or stateful SQL is forbidden"));
  assert.ok(source.includes("assert.doesNotMatch(normalized,"));
});

test("reports aggregate row counts and migration history without selecting business row contents", () => {
  assert.ok(source.includes("SELECT COUNT(*) AS count FROM"));
  assert.ok(source.includes("AUDIT_TABLE_ROW_COUNTS="));
  assert.ok(source.includes("AUDIT_TOTAL_APPLICATION_ROWS="));
  assert.ok(source.includes("SELECT * FROM d1_migrations"));
  assert.ok(!source.includes('SELECT * FROM "' + 'table' + '"'));
});

test("does not deploy Workers or apply migrations", () => {
  assert.ok(source.includes("NO_D1_WRITES_OR_MIGRATIONS=YES"));
  assert.ok(source.includes("NO_WORKER_DEPLOYED=YES"));
  assert.ok(!source.includes("wrangler deploy"));
  assert.ok(!source.includes("wrangler d1 migrations apply"));
});
