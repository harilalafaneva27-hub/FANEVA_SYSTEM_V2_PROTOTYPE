import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifyAppendOnlyBaseline, buildExpiredBootstrapLockQuery } from "./disposable-staging-d1-append-only-roundtrip.mjs";

const nowSeconds = 200;
const base = {
  tableCounts: { auth_principals: 1, auth_sessions: 2, device_registry: 1, business_sales: 0 },
  bootstrapRows: [
    { status: "LOCKED", expires_at: 100, failed_attempts: 0, max_attempts: 5, consumed_at: null },
    { status: "CONSUMED", expires_at: 110, failed_attempts: 0, max_attempts: 5, consumed_at: 90 },
  ],
  events: [],
  heads: [{ last_event_hash: "0".repeat(64), last_sequence: 0 }],
  foreignKeyViolations: [],
  nowSeconds,
};

test("append-only preflight accepts preserved rows and quarantined expired bootstraps", () => {
  const result = verifyAppendOnlyBaseline(base);
  assert.equal(result.existingBootstrapRows, 2);
  assert.equal(result.foreignKeyViolations, 0);
});

test("append-only preflight accepts an expired unused ISSUED bootstrap without modifying it", () => {
  const value = structuredClone(base);
  value.bootstrapRows[0] = {
    status: "ISSUED",
    issued_at: -1800,
    expires_at: 0,
    failed_attempts: 0,
    max_attempts: 5,
    consumed_at: null,
    consumed_by_principal_id: null,
  };
  const result = verifyAppendOnlyBaseline(value);
  assert.equal(result.existingBootstrapRows, 2);
});

test("append-only preflight refuses an unexpired ISSUED bootstrap", () => {
  const value = structuredClone(base);
  value.bootstrapRows[0] = {
    status: "ISSUED",
    issued_at: 100,
    expires_at: 1900,
    failed_attempts: 0,
    max_attempts: 5,
    consumed_at: null,
    consumed_by_principal_id: null,
  };
  assert.throws(() => verifyAppendOnlyBaseline(value), /not expired/);
});

test("append-only preflight refuses malformed or consumed ISSUED bootstrap rows", () => {
  const value = structuredClone(base);
  value.bootstrapRows[0] = {
    status: "ISSUED",
    issued_at: -1800,
    expires_at: 1,
    failed_attempts: 0,
    max_attempts: 5,
    consumed_at: null,
    consumed_by_principal_id: null,
  };
  assert.throws(() => verifyAppendOnlyBaseline(value), /lifetime is invalid/);
  value.bootstrapRows[0].expires_at = 0;
  value.bootstrapRows[0].consumed_by_principal_id = "unexpected";
  assert.throws(() => verifyAppendOnlyBaseline(value), /consuming principal/);
});

test("append-only preflight refuses unexpired historical bootstrap", () => {
  const value = structuredClone(base);
  value.bootstrapRows[0].expires_at = nowSeconds + 1;
  assert.throws(() => verifyAppendOnlyBaseline(value), /not expired/);
});

test("append-only preflight refuses foreign-key violations", () => {
  const value = structuredClone(base);
  value.foreignKeyViolations = [{ table: "auth_sessions" }];
  assert.throws(() => verifyAppendOnlyBaseline(value), /foreign-key violations/);
});

test("append-only preflight refuses a broken security audit chain", () => {
  const value = structuredClone(base);
  value.heads[0].last_sequence = 1;
  assert.throws(() => verifyAppendOnlyBaseline(value), /sequence does not match/);
});

test("expired bootstrap quarantine is narrowly scoped and timestamp-bound", () => {
  const query = buildExpiredBootstrapLockQuery(5000);
  assert.deepEqual(query.params, [5000]);
  assert.match(query.sql, /^UPDATE owner_bootstrap SET status='LOCKED'/);
  assert.match(query.sql, /status='ISSUED'/);
  assert.match(query.sql, /expires_at<=\\?/);
  assert.match(query.sql, /expires_at=issued_at\\+1800/);
  assert.match(query.sql, /failed_attempts=0/);
  assert.match(query.sql, /max_attempts=5/);
  assert.match(query.sql, /consumed_at IS NULL/);
  assert.match(query.sql, /consumed_by_principal_id IS NULL/);
  assert.throws(() => buildExpiredBootstrapLockQuery(0), /timestamp is invalid/);
});

test("runner has no D1 delete or migration execution path and only one guarded bootstrap update", async () => {
  const source = await readFile(new URL("./disposable-staging-d1-append-only-roundtrip.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /DELETE\\s+FROM/i);
  const updates = source.match(/UPDATE\\s+owner_bootstrap/gi) ?? [];
  assert.equal(updates.length, 1);
  assert.match(source, /expires_at<=\\?/);
  assert.match(source, /consumed_by_principal_id IS NULL/);
  assert.doesNotMatch(source, /d1\\s+migrations\\s+apply/i);
  assert.doesNotMatch(source, /applyMigrations\\s*\\(/);
});


test("preview failure classifier exposes only safe error categories", async () => {
  const { classifyWranglerPreviewFailure } = await import("./disposable-staging-d1-append-only-roundtrip.mjs");
  const result = classifyWranglerPreviewFailure(
    "D1_ERROR: no such column: private_column\npassword=super-secret",
    ["super-secret"],
  );
  assert.deepEqual(result, {
    failureClass: "SQLITE_NO_SUCH_COLUMN",
    exceptionType: "D1_ERROR",
  });
  assert.equal(JSON.stringify(result).includes("super-secret"), false);
});

test("preview failure classifier does not guess when no runtime exception was captured", async () => {
  const { classifyWranglerPreviewFailure } = await import("./disposable-staging-d1-append-only-roundtrip.mjs");
  assert.deepEqual(classifyWranglerPreviewFailure("wrangler ready"), {
    failureClass: "NO_WORKER_EXCEPTION_CAPTURED",
    exceptionType: "NOT_CAPTURED",
  });
});
