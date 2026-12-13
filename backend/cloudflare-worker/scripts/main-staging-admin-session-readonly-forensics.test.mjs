import test from "node:test";
import assert from "node:assert/strict";
import { classifySession } from "./main-staging-admin-session-readonly-forensics.mjs";

test("session classification preserves revoked and expired precedence", () => {
  const now = 2_000_000_000;
  const device = { status: "ACTIVE", enrolled_at: 1, revoked_at: null, key_version: 2 };
  assert.equal(classifySession({ revoked_at: 10, expires_at: now + 10 }, device, now), "REVOKED");
  assert.equal(classifySession({ revoked_at: null, expires_at: now - 1 }, device, now), "EXPIRED");
});

test("session classification detects device and key failures", () => {
  const now = 2_000_000_000;
  const session = { revoked_at: null, expires_at: now + 10, device_key_version: 3 };
  assert.equal(classifySession(session, null, now), "DEVICE_RECORD_MISSING");
  assert.equal(classifySession(session, { status: "PENDING", enrolled_at: null, revoked_at: null, key_version: 3 }, now), "DEVICE_NOT_ACTIVE");
  assert.equal(classifySession(session, { status: "ACTIVE", enrolled_at: 1, revoked_at: null, key_version: 2 }, now), "KEY_VERSION_MISMATCH");
  assert.equal(classifySession(session, { status: "ACTIVE", enrolled_at: 1, revoked_at: null, key_version: 3 }, now), "ACTIVE");
});
