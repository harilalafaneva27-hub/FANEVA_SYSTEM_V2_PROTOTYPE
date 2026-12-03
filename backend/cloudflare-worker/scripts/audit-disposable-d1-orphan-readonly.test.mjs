import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("./audit-disposable-d1-orphan-readonly.mjs", import.meta.url), "utf8");

test("pins the exact approved Cloudflare account and Disposable D1", () => {
  assert.match(source, /APPROVED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560"/);
  assert.match(source, /APPROVED_DATABASE_NAME = "faneva-v2-disposable-20261121"/);
  assert.match(source, /APPROVED_DATABASE_ID = "6463c2a0-62bd-4ca7-834c-e5fedd8e5d98"/);
  assert.match(source, /assert\.equal\(ACCOUNT_ID, APPROVED_ACCOUNT_ID/);
});

test("checks pinned account and exact D1 identity before issuing D1 SQL", () => {
  // The account ID is pinned locally; do not require the broader GET /accounts/{id} API.
  assert.match(source, /assert\.equal\(ACCOUNT_ID, APPROVED_ACCOUNT_ID/);
  // Reject only the forbidden broad GET /accounts/{id} request.
  // The approved account-scoped D1 metadata endpoint must remain allowed.
  assert.doesNotMatch(source, /request\(["'`]\/accounts\/["'`]\s*\+\s*APPROVED_ACCOUNT_ID\s*\)/);
  assert.match(source, /request\(["'`]\/accounts\/["'`]\s*\+\s*APPROVED_ACCOUNT_ID\s*\+\s*["'`]\/d1\/database\/["'`]\s*\+\s*APPROVED_DATABASE_ID\)/);
  const databaseCheck = source.indexOf("const db = await request(");
  const uuidCheck = source.indexOf("assert.equal(db.uuid, APPROVED_DATABASE_ID");
  const nameCheck = source.indexOf("assert.equal(db.name, APPROVED_DATABASE_NAME");
  const firstSql = source.indexOf("const schema = await select(");
  assert.ok(databaseCheck >= 0 && uuidCheck > databaseCheck &&
    nameCheck > uuidCheck && firstSql > nameCheck);
});

test("contains a strict SELECT-only SQL gate and rejects multi-statements", () => {
  assert.ok(source.includes("assert.match(normalized, /^SELECT\\b/i"));
  assert.ok(source.includes('assert.ok(!normalized.includes(";"), "Multiple SQL statements are forbidden");'));
  assert.match(source, /INSERT\|UPDATE\|DELETE\|REPLACE\|DROP\|ALTER\|CREATE/);
  assert.match(source, /Mutating or stateful SQL is forbidden/);
});

test("sanitizes actual CR, LF and tab characters in Cloudflare error messages", () => {
  assert.ok(source.includes(String.raw`replace(/[\r\n\t]+/g, " ")`));
  const sanitize = value => String(value ?? "unknown").replace(/[\r\n\t]+/g, " ").slice(0, 300);
  assert.equal(sanitize("first\r\nsecond\tthird"), "first second third");
  assert.equal(sanitize(null), "unknown");
});

test("excludes Cloudflare-managed and SQLite internal tables from row-count queries", () => {
  assert.match(source, /function isApplicationTable\(row\)/);
  assert.match(source, /!row\.name\.startsWith\("sqlite_"\)/);
  assert.match(source, /!row\.name\.startsWith\("_cf_"\)/);
  assert.match(source, /AUDIT_EXCLUDED_INTERNAL_TABLES=/);

  const isApplicationTable = row => row?.type === "table" &&
    typeof row.name === "string" &&
    !row.name.startsWith("sqlite_") &&
    !row.name.startsWith("_cf_");

  assert.equal(isApplicationTable({ type: "table", name: "_cf_KV" }), false);
  assert.equal(isApplicationTable({ type: "table", name: "sqlite_sequence" }), false);
  assert.equal(isApplicationTable({ type: "table", name: "owner_bootstrap" }), true);
  assert.equal(isApplicationTable({ type: "table", name: "d1_migrations" }), true);
  assert.equal(isApplicationTable({ type: "view", name: "business_summary" }), false);
});

test("counts known orphan fixtures only in their intended application tables and reports context", () => {
  assert.match(source, /\["owner_bootstrap", "bootstrap_id", BOOTSTRAP_ID\]/);
  assert.match(source, /\["device_registry", "device_id", DEVICE_ID\]/);
  assert.match(source, /\["request_nonces", "device_id", DEVICE_ID\]/);
  assert.match(source, /Read-only fixture count failed for table=/);
  assert.match(source, /column=/);
  assert.match(source, /TABLE_MISSING/);
});

test("validates returned row counts as safe non-negative integers", () => {
  assert.match(source, /Number\.isSafeInteger\(count\) && count >= 0/);
});

test("audits schema objects, migration history, all application-table counts and known fixture IDs", () => {
  assert.match(source, /FROM sqlite_master/);
  assert.match(source, /SELECT \* FROM d1_migrations/);
  assert.match(source, /AUDIT_TABLE_COUNTS=/);
  assert.match(source, /AUDIT_TARGET_FIXTURE_COUNTS=/);
});

test("does not invoke migrations, cleanup, Wrangler deploy, or mutation SQL", () => {
  assert.doesNotMatch(source, /wrangler\s+deploy|wrangler\s+d1\s+migrations\s+apply/i);
  assert.doesNotMatch(source, /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|DROP\s+TABLE|CREATE\s+TABLE)\b/i);
});
