import test from "node:test";
import assert from "node:assert/strict";
import {
  EXPECTED_STAGING_D1_ID, EXPECTED_STAGING_D1_NAME, EXPECTED_STAGING_WORKER_NAME,
  EXPECTED_STAGING_WORKER_URL, REQUIRED_ISSUER_CONFIRMATION,
  generateRecoveryCode, hashRecoveryCode, issueMainStagingAdminDeviceRecovery,
} from "./issue-admin-device-recovery-main-staging.mjs";

const accountId = "b348dbb1c44604771fe12727de99b560";
const targetDeviceId = "dev_" + "a".repeat(64);

function fixtureFetch({ existingChallenge = [], pending = true } = {}) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    const u = String(url);
    if (u === `${EXPECTED_STAGING_WORKER_URL}/health`) {
      return new Response(JSON.stringify({ ok: true, service: "faneva-v2-staging", environment: "staging", maintenanceMode: false }));
    }
    if (u.endsWith(`/d1/database/${EXPECTED_STAGING_D1_ID}`)) {
      return new Response(JSON.stringify({ success: true, result: { uuid: EXPECTED_STAGING_D1_ID, name: EXPECTED_STAGING_D1_NAME } }));
    }
    if (u.endsWith(`/workers/scripts/${EXPECTED_STAGING_WORKER_NAME}/settings`)) {
      return new Response(JSON.stringify({ success: true, result: { bindings: [{ type: "d1", name: "DB", id: EXPECTED_STAGING_D1_ID }] } }));
    }
    const body = JSON.parse(init.body);
    let result = { success: true, results: [], meta: { changes: 0 } };
    if (body.sql.includes("SELECT principal_id,username_normalized FROM auth_principals")) {
      result.results = [{ principal_id: "usr_existing_admin", username_normalized: "admin" }];
    } else if (body.sql.includes("SELECT device_id,status FROM device_registry")) {
      result.results = pending ? [{ device_id: targetDeviceId, status: "PENDING" }] : [];
    } else if (body.sql.includes("SELECT recovery_id,status,expires_at")) {
      result.results = existingChallenge;
    } else if (body.sql.startsWith("INSERT INTO admin_device_recovery_challenges")) {
      assert.equal(body.params[3], targetDeviceId);
      assert.match(body.params[1], /^[a-f0-9]{64}$/);
      result.meta.changes = 1;
    }
    return new Response(JSON.stringify({ success: true, result: [result] }));
  };
  return { fetchImpl, requests };
}

test("recovery code is 256-bit base64url; only its SHA-256 digest is persisted", () => {
  const code = generateRecoveryCode();
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  assert.match(hashRecoveryCode(code), /^[a-f0-9]{64}$/);
  assert.notEqual(hashRecoveryCode(code), code);
});

test("typed confirmation is required before any network request", async () => {
  const fixture = fixtureFetch();
  await assert.rejects(() => issueMainStagingAdminDeviceRecovery({
    confirmation: "yes", d1Token: "d1", workerReadToken: "worker", accountId,
    databaseId: EXPECTED_STAGING_D1_ID, targetDeviceId, adminUsername: "admin",
    fetchImpl: fixture.fetchImpl,
  }), /TYPED_CONFIRMATION_REQUIRED/);
  assert.equal(fixture.requests.length, 0);
});

test("non-Main-Staging D1 is refused before network requests", async () => {
  const fixture = fixtureFetch();
  await assert.rejects(() => issueMainStagingAdminDeviceRecovery({
    confirmation: REQUIRED_ISSUER_CONFIRMATION, d1Token: "d1", workerReadToken: "worker",
    accountId, databaseId: "60017657-0fd2-43c7-89d4-cad3be6ebaec",
    targetDeviceId, adminUsername: "admin", fetchImpl: fixture.fetchImpl,
  }), /STAGING_D1_ID_MISMATCH/);
  assert.equal(fixture.requests.length, 0);
});

test("requires exact Worker D1 binding, OFF maintenance, one ACTIVE ADMIN and exact PENDING device", async () => {
  const fixture = fixtureFetch();
  const issued = await issueMainStagingAdminDeviceRecovery({
    confirmation: REQUIRED_ISSUER_CONFIRMATION, d1Token: "d1", workerReadToken: "worker",
    accountId, databaseId: EXPECTED_STAGING_D1_ID, targetDeviceId, adminUsername: "ADMIN",
    fetchImpl: fixture.fetchImpl, now: 1_800_000_000,
  });
  assert.match(issued.code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.expiresAt, 1_800_000_900);
  const write = fixture.requests.find(r => r.init.body?.includes("INSERT INTO admin_device_recovery_challenges"));
  assert.ok(write);
  assert.equal(write.init.body.includes(issued.code), false);
});

test("refuses to overwrite or lock an existing outstanding challenge", async () => {
  const fixture = fixtureFetch({ existingChallenge: [{ recovery_id: "opaque", status: "ISSUED", expires_at: 1 }] });
  await assert.rejects(() => issueMainStagingAdminDeviceRecovery({
    confirmation: REQUIRED_ISSUER_CONFIRMATION, d1Token: "d1", workerReadToken: "worker",
    accountId, databaseId: EXPECTED_STAGING_D1_ID, targetDeviceId, adminUsername: "admin",
    fetchImpl: fixture.fetchImpl,
  }), /OUTSTANDING_RECOVERY_CHALLENGE_EXISTS_REFUSING_TO_MUTATE/);
  assert.equal(fixture.requests.some(r => r.init.body?.startsWith('{"sql":"INSERT INTO admin_device_recovery_challenges')), false);
});
