import test from "node:test";
import assert from "node:assert/strict";
import {
  TARGET_DB_ID, TARGET_DB_NAME, EXPECTED_WORKER, EXPECTED_STORES,
  classifySession, summarizeAuthState,
} from "./staging-auth-foundation-readonly-audit.mjs";

test("audit is pinned to the exact protected staging D1 and Worker", () => {
  assert.equal(TARGET_DB_ID, "db0a27e3-898c-4116-8730-7bd1da0a1a10");
  assert.equal(TARGET_DB_NAME, "faneva-v2-staging-db");
  assert.equal(EXPECTED_WORKER, "faneva-v2-staging-api");
  assert.deepEqual(EXPECTED_STORES, ["A1", "A2", "A3", "A4", "A5"]);
});

test("session classification fails closed for revoked, expired, inactive-device and key mismatch", () => {
  const base = { revoked_at: null, expires_at: 200, device_status: "ACTIVE",
    device_key_version: 2, key_version: 2, device_enrolled_at: 1, device_revoked_at: null };
  assert.equal(classifySession(base, 100), "ACTIVE");
  assert.equal(classifySession({ ...base, revoked_at: 1 }, 100), "REVOKED");
  assert.equal(classifySession({ ...base, expires_at: 99 }, 100), "EXPIRED");
  assert.equal(classifySession({ ...base, device_status: "PENDING" }, 100), "DEVICE_NOT_ACTIVE");
  assert.equal(classifySession({ ...base, device_enrolled_at: null }, 100), "DEVICE_NOT_ACTIVE");
  assert.equal(classifySession({ ...base, device_revoked_at: 1 }, 100), "DEVICE_NOT_ACTIVE");
  assert.equal(classifySession({ ...base, key_version: 1 }, 100), "KEY_VERSION_MISMATCH");
});

test("summary requires one active ADMIN, consumed bootstrap, exact A1-A5 grants and valid session", () => {
  const summary = summarizeAuthState({
    admins: [{ status: "ACTIVE" }],
    grants: EXPECTED_STORES.map(store_id => ({ store_id })),
    bootstrap: [{ status: "CONSUMED", consumed_at: 150, consumed_by_admin: 1 }],
    sessions: [{ expires_at: 200, revoked_at: null, device_status: "ACTIVE",
      device_key_version: 2, key_version: 2, device_enrolled_at: 1, device_revoked_at: null, device_id: "internal-only" }],
    nowSeconds: 100,
  });
  assert.deepEqual(summary.checks, {
    exactlyOneActiveAdmin: true, bootstrapConsumed: true,
    grantsExactlyA1ToA5: true, atLeastOneValidAdminSession: true,
  });
  assert.equal(summary.sessions.deviceCount, 1);
  assert.equal(JSON.stringify(summary).includes("internal-only"), false);
});

test("summary flags missing bootstrap, wrong grants and invalid sessions", () => {
  const summary = summarizeAuthState({
    admins: [{ status: "ACTIVE" }],
    grants: [{ store_id: "A1" }],
    bootstrap: [{ status: "ISSUED", consumed_at: null, consumed_by_admin: 0 }],
    sessions: [{ expires_at: 10, revoked_at: null, device_status: "ACTIVE",
      device_key_version: 1, key_version: 1, device_enrolled_at: 1, device_revoked_at: null, device_id: "internal-only" }],
    nowSeconds: 100,
  });
  assert.equal(summary.checks.bootstrapConsumed, false);
  assert.equal(summary.checks.grantsExactlyA1ToA5, false);
  assert.equal(summary.checks.atLeastOneValidAdminSession, false);
});

test("summary does not return principal, device, bootstrap, password or token identifiers", () => {
  const summary = summarizeAuthState({
    admins: [{ principal_id: "secret-principal", status: "ACTIVE" }],
    grants: EXPECTED_STORES.map(store_id => ({ store_id })),
    bootstrap: [{ bootstrap_id: "secret-bootstrap", status: "CONSUMED", consumed_at: 150, consumed_by_admin: 1 }],
    sessions: [{ session_id: "secret-session", device_id: "secret-device", expires_at: 200,
      revoked_at: null, device_status: "ACTIVE", device_key_version: 1, key_version: 1, device_enrolled_at: 1, device_revoked_at: null }],
    nowSeconds: 100,
  });
  const serialized = JSON.stringify(summary);
  for (const secret of ["secret-principal", "secret-bootstrap", "secret-session", "secret-device"]) {
    assert.equal(serialized.includes(secret), false);
  }
});
