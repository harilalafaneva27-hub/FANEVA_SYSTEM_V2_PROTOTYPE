import test from "node:test";
import assert from "node:assert/strict";
import {
  EXPECTED_DISPOSABLE_D1_ID, EXPECTED_DISPOSABLE_D1_NAME,
  REQUIRED_ISSUER_CONFIRMATION, generateRecoveryCode, hashRecoveryCode, issueAdminDeviceRecovery,
} from "./issue-admin-device-recovery-disposable.mjs";

const accountId = "b348dbb1c44604771fe12727de99b560";
const targetDeviceId = "dev_" + "a".repeat(64);

test("recovery code is 256-bit base64url and only its digest is stored", async () => {
  const code = generateRecoveryCode();
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  const digest = hashRecoveryCode(code);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.notEqual(digest, code);
});

test("issuer requires the exact typed confirmation before any Cloudflare request", async () => {
  let calls = 0;
  await assert.rejects(() => issueAdminDeviceRecovery({
    confirmation: "yes", d1Token: "d1", workerReadToken: "worker", accountId,
    databaseId: EXPECTED_DISPOSABLE_D1_ID, targetDeviceId, adminUsername: "admin",
    fetchImpl: async () => { calls++; throw new Error("must not be called"); },
  }), /TYPED_CONFIRMATION_REQUIRED/);
  assert.equal(calls, 0);
});

test("issuer refuses a non-pinned D1 before making network calls", async () => {
  let calls = 0;
  await assert.rejects(() => issueAdminDeviceRecovery({
    confirmation: REQUIRED_ISSUER_CONFIRMATION,
    d1Token: "d1", workerReadToken: "worker", accountId,
    databaseId: "not-the-disposable-db", targetDeviceId, adminUsername: "admin",
    fetchImpl: async () => { calls++; throw new Error("must not be called"); },
  }), /DISPOSABLE_D1_ID_MISMATCH/);
  assert.equal(calls, 0);
});

test("issuer binds one ACTIVE ADMIN and one exact PENDING device on the pinned Disposable D1", async () => {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    if (String(url).endsWith("/d1/database/" + EXPECTED_DISPOSABLE_D1_ID)) {
      return new Response(JSON.stringify({ success: true, result: { uuid: EXPECTED_DISPOSABLE_D1_ID, name: EXPECTED_DISPOSABLE_D1_NAME } }));
    }
    if (String(url).endsWith("/workers/scripts/faneva-v2-disposable-sync-preview/settings")) {
      return new Response(JSON.stringify({ success: true, result: { bindings: [{ type: "d1", name: "DB", id: EXPECTED_DISPOSABLE_D1_ID }] } }));
    }
    const body = JSON.parse(init.body);
    const sql = body.sql;
    let result = { success: true, results: [], meta: { changes: 0 } };
    if (sql.includes("SELECT principal_id,username_normalized FROM auth_principals")) {
      result.results = [{ principal_id: "usr_existing_admin", username_normalized: "admin" }];
    } else if (sql.includes("SELECT device_id,status FROM device_registry")) {
      result.results = [{ device_id: targetDeviceId, status: "PENDING" }];
    } else if (sql.startsWith("INSERT INTO admin_device_recovery_challenges")) {
      assert.equal(body.params[3], targetDeviceId);
      assert.match(body.params[1], /^[a-f0-9]{64}$/);
      assert.equal(body.params.includes("admin"), false);
      result.meta.changes = 1;
    }
    return new Response(JSON.stringify({ success: true, result: [result] }));
  };
  const issued = await issueAdminDeviceRecovery({
    confirmation: REQUIRED_ISSUER_CONFIRMATION,
    d1Token: "d1", workerReadToken: "worker", accountId,
    databaseId: EXPECTED_DISPOSABLE_D1_ID, targetDeviceId, adminUsername: "ADMIN",
    fetchImpl, now: 1_800_000_000,
  });
  assert.match(issued.code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.expiresAt, 1_800_000_900);
  const writeBody = requests.map(r => r.init.body).filter(Boolean).join("\\n");
  assert.equal(writeBody.includes(issued.code), false);
  assert.equal(writeBody.includes(REQUIRED_ISSUER_CONFIRMATION), false);
});
