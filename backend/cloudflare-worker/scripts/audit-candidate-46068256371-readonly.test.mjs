import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("./audit-candidate-46068256371-readonly.mjs", import.meta.url), "utf8");

test("pins the exact disposable database and approved account", () => {
  assert.match(source, /APPROVED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560"/);
  assert.match(source, /APPROVED_DATABASE_NAME = "faneva-v2-disposable-46068256371-1"/);
  assert.match(source, /APPROVED_DATABASE_ID = "35bc65fb-2574-4d45-a9e2-0a197b8c9fd3"/);
  assert.match(source, /assert.equal\(ACCOUNT_ID, APPROVED_ACCOUNT_ID/);
});

test("verifies exact D1 identity before querying SQLite", () => {
  const metadata = source.indexOf("const db = await request(");
  const uuid = source.indexOf("assert.equal(db.uuid, APPROVED_DATABASE_ID");
  const name = source.indexOf("assert.equal(db.name, APPROVED_DATABASE_NAME");
  const schema = source.indexOf("const schema = await select(");
  assert.ok(metadata >= 0 && uuid > metadata && name > uuid && schema > name);
});

test("allows SELECT only and rejects mutation, stateful commands and multi-statements", () => {
  assert.match(source, /assert.match\(normalized, \/\^SELECT\\\\b\/i/);
  assert.match(source, /Multiple SQL statements are forbidden/);
  assert.match(source, /INSERT\|UPDATE\|DELETE\|REPLACE\|DROP\|ALTER\|CREATE/);
  assert.match(source, /Mutating or stateful SQL is forbidden/);
});

test("reports row counts and migration history without selecting business row contents", () => {
  assert.match(source, /SELECT COUNT\(\*\) AS count FROM/);
  assert.match(source, /AUDIT_TABLE_ROW_COUNTS=/);
  assert.match(source, /AUDIT_TOTAL_APPLICATION_ROWS=/);
  assert.match(source, /SELECT \* FROM d1_migrations/);
  assert.doesNotMatch(source, /SELECT \* FROM ["']\s*\+\s*table/);
});

test("does not deploy Workers or apply migrations", () => {
  assert.match(source, /NO_D1_WRITES_OR_MIGRATIONS=YES/);
  assert.match(source, /NO_WORKER_DEPLOYED=YES/);
  assert.doesNotMatch(source, /wrangler\\s+deploy|wrangler\\s+d1\\s+migrations\\s+apply/i);
});
