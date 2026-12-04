import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifyAppendOnlyBaseline } from "./disposable-staging-d1-append-only-roundtrip.mjs";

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

test("append-only preflight refuses any pre-existing ISSUED bootstrap", () => {
  const value = structuredClone(base);
  value.bootstrapRows[0].status = "ISSUED";
  assert.throws(() => verifyAppendOnlyBaseline(value), /locked or consumed/);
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

test("runner has no D1 delete, bootstrap update, or migration execution path", async () => {
  const source = await readFile(new URL("./disposable-staging-d1-append-only-roundtrip.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /DELETE\s+FROM/i);
  assert.doesNotMatch(source, /UPDATE\s+owner_bootstrap/i);
  assert.doesNotMatch(source, /d1\s+migrations\s+apply/i);
  assert.doesNotMatch(source, /applyMigrations\s*\(/);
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
