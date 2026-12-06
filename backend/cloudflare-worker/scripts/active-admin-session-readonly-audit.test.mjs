import test from "node:test";
import assert from "node:assert/strict";
import { classifySession, sanitizeMetadata } from "./active-admin-session-readonly-audit.mjs";

test("session classification distinguishes revoked, expired, and active", () => {
  const now = 2_000_000_000;
  assert.equal(classifySession({ revoked_at: 10, expires_at: now + 10 }, now), "REVOKED");
  assert.equal(classifySession({ revoked_at: null, expires_at: now - 1 }, now), "EXPIRED");
  assert.equal(classifySession({ revoked_at: null, expires_at: now + 1 }, now), "ACTIVE");
});

test("metadata output is allowlisted and excludes identifiers and arbitrary values", () => {
  const result = sanitizeMetadata(JSON.stringify({
    reason: "test-quarantine",
    operation: "disable-admin",
    principalId: "must-not-leak",
    token: "must-not-leak",
    unknownField: "must-not-leak",
  }));
  assert.deepEqual(result, {
    parseable: true,
    fields: { reason: "test-quarantine", operation: "disable-admin" },
  });
  assert.deepEqual(sanitizeMetadata("not-json"), { parseable: false });
});
