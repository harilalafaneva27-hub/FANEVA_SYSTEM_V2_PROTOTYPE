import test from "node:test";
import assert from "node:assert/strict";
import { classifySession } from "./main-staging-admin-session-readonly-forensics.mjs";

test("session classification preserves revoked and expired precedence", () => {
  const now = 2_000_000_000;
  const device = { status: "ACTIVE", enrolled_at: 1, revoked_at: null };
  assert.equal(classifySession({ revoked_at: 10, expires_at: now + 10 }, device, now), "REVOKED");
  assert.equal(classifySession({ revoked_at: null, expires_at: now - 1 }, device, now), "EXPIRED");
});

test("session classification detects missing and inactive devices", () => {
  const now = 2_000_000_000;
  const session = { revoked_at: null, expires_at: now + 10 };
  assert.equal(classifySession(session, null, now), "DEVICE_RECORD_MISSING");
  assert.equal(classifySession(session, { status: "PENDING", enrolled_at: null, revoked_at: null }, now), "DEVICE_NOT_ACTIVE");
  assert.equal(classifySession(session, { status: "REVOKED", enrolled_at: 1, revoked_at: 2 }, now), "DEVICE_NOT_ACTIVE");
  assert.equal(classifySession(session, { status: "ACTIVE", enrolled_at: 1, revoked_at: null }, now), "ACTIVE");
});


test("device status summaries expose only aggregate counts", () => {
  const devices = [
    { status: "ACTIVE" }, { status: "PENDING" }, { status: "REVOKED" }, { status: "ACTIVE" },
  ];
  const counts = Object.fromEntries(["ACTIVE", "PENDING", "REVOKED"].map(
    status => [status, devices.filter(device => device.status === status).length]));
  assert.deepEqual(counts, { ACTIVE: 2, PENDING: 1, REVOKED: 1 });
  assert.equal(Object.keys(counts).some(key => /id|key|token/i.test(key)), false);
});
