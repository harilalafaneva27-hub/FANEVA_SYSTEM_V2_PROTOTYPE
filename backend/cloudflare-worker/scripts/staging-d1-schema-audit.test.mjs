import test from "node:test";
import assert from "node:assert/strict";
import { assertReadOnlyStatement, EXPECTED_MIGRATIONS, migrationDiff, schemaFingerprint, formatCloudflareErrors, TARGET_DB_ID, TARGET_DB_NAME } from "./staging-d1-schema-audit.mjs";
test("targets only the known protected staging database", () => {
 assert.equal(TARGET_DB_ID,"db0a27e3-898c-4116-8730-7bd1da0a1a10"); assert.equal(TARGET_DB_NAME,"faneva-v2-staging-db");
});
test("migration contract contains 0001 through 0009", () => { assert.equal(EXPECTED_MIGRATIONS.length,9); assert.match(EXPECTED_MIGRATIONS[8],/^0009_/); });
test("exact migration history is accepted", () => { assert.equal(migrationDiff([...EXPECTED_MIGRATIONS]).orderedExactMatch,true); });
test("missing and unexpected migrations are reported", () => {
 const d=migrationDiff(EXPECTED_MIGRATIONS.slice(0,8).concat("0010_unexpected.sql"));
 assert.deepEqual(d.missing,["0009_sync_mutation_store_scope.sql"]); assert.deepEqual(d.unexpected,["0010_unexpected.sql"]); assert.equal(d.orderedExactMatch,false);
});
test("only SELECT statements are accepted, including read-only PRAGMA table functions", () => {
 assert.doesNotThrow(()=>assertReadOnlyStatement("SELECT name FROM d1_migrations"));
 assert.doesNotThrow(()=>assertReadOnlyStatement("SELECT * FROM pragma_integrity_check()"));
 assert.doesNotThrow(()=>assertReadOnlyStatement("SELECT * FROM pragma_foreign_key_check()"));
 assert.doesNotThrow(()=>assertReadOnlyStatement("SELECT \"table\", \"from\", \"to\" FROM pragma_foreign_key_list('business_customer_store_accounts')"));
 for (const q of ["DELETE FROM auth_sessions","PRAGMA integrity_check","PRAGMA foreign_key_check","PRAGMA foreign_keys=OFF","PRAGMA writable_schema=ON","SELECT 1; DELETE FROM auth_sessions"]) assert.throws(()=>assertReadOnlyStatement(q));
});
test("live audit avoids D1-blocked integrity and foreign-key PRAGMA functions", async () => {
 const { readFile } = await import("node:fs/promises");
 const source = await readFile(new URL("./staging-d1-schema-audit.mjs", import.meta.url), "utf8");
 assert.doesNotMatch(source, /(?:FROM|JOIN)\\s+pragma_(?:integrity_check|foreign_key_check|foreign_key_list|table_info)\\s*\\(/i);
 assert.match(source, /STAGING_POST_MIGRATION_AUDIT_PASS_WITH_LIMITATIONS/);
});
test("schema fingerprint is order independent", () => {
 const a=[{type:"table",name:"a",sql:"CREATE TABLE a(x)"},{type:"index",name:"b",sql:"CREATE INDEX b ON a(x)"}];
 assert.equal(schemaFingerprint(a),schemaFingerprint([...a].reverse()));
});

test("Cloudflare API diagnostics include nested D1 errors and redact credentials", () => {
 const details = formatCloudflareErrors({
  errors: [{ code: 7500, message: "outer failure" }],
  result: [{ success: false, error: { code: 7500, message: "SQL execution failed for Bearer abc123 token=secret-value" } }]
 });
 assert.match(details, /outer failure/);
 assert.match(details, /SQL execution failed/);
 assert.match(details, /REDACTED/);
 assert.doesNotMatch(details, /abc123|secret-value/);
});
test("Cloudflare API diagnostics handle an empty error payload", () => {
 assert.equal(formatCloudflareErrors({}), "no Cloudflare error details returned");
});
