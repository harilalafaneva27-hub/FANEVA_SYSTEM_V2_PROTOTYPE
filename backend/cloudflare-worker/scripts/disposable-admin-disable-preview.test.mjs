import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { injectQuarantineToken } from "./disposable-admin-disable-preview.mjs";

const worker = await readFile(new URL("./disposable-admin-disable-preview-worker.mjs", import.meta.url), "utf8");
const runner = await readFile(new URL("./disposable-admin-disable-preview.mjs", import.meta.url), "utf8");
const roundtrip = await readFile(new URL("./disposable-staging-d1-append-only-roundtrip.mjs", import.meta.url), "utf8");
const workflow = await readFile(new URL("../../../.github/workflows/disposable-d1-append-only-roundtrip.yml", import.meta.url), "utf8");

test("ADMIN quarantine uses one atomic D1 batch and authoritative SELECT readback", () => {
  assert.match(worker, /db\.batch\(\[disable,revoke,append\]\)/);
  assert.match(worker, /role='ADMIN' AND status='ACTIVE'/);
  assert.match(worker, /principalId!==ADMIN_PRINCIPAL_ID \|\| username!==ADMIN_USERNAME/);
  assert.match(worker, /const ADMIN_PRINCIPAL_ID = "usr_11b31593b8034784bd5ab330d91067a4"/);
  assert.match(worker, /const ADMIN_USERNAME = "rt_admin_fc45ef282054"/);
  assert.match(runner, /const ADMIN_PRINCIPAL_ID_PIN = "usr_11b31593b8034784bd5ab330d91067a4"/);
  assert.match(runner, /const ADMIN_USERNAME_PIN = "rt_admin_fc45ef282054"/);
  assert.match(runner, /active\.principal_id === ADMIN_PRINCIPAL_ID_PIN/);
  assert.match(runner, /username === ADMIN_USERNAME_PIN/);
  assert.match(runner, /ADMIN_DEVICE_RECOVERY_COMPLETED/);
  assert.match(runner, /ADMIN_QUARANTINE_VERIFIED_RECOVERY_PRESERVED=PASS/);
  assert.match(runner, /preservedActiveAdminId/);
  assert.match(runner, /preservedSessionCount/);
  assert.match(worker, /changes\(\)=1/);
  assert.match(worker, /CASE WHEN changes\(\)=\?6/);
  assert.match(worker, /SECURITY-AUDIT/);
  assert.match(worker, /triggers abort the D1 batch|append-only/i);
  assert.match(worker, /D1 meta\.changes is not a reliable audit-INSERT success signal/);
  assert.match(worker, /ATOMIC_BATCH_RESULT_INVALID/);
  assert.match(worker, /SELECT sequence,event_id,event_type,outcome,metadata_json FROM security_audit_events/);
  assert.match(worker, /activeAdminsAfter\.count\)===0/);
  assert.match(worker, /AUDIT_CHAIN_READBACK_FAILED/);
  assert.doesNotMatch(worker, /changes\[2\]!==1/);
  assert.match(worker, /PRAGMA foreign_key_check/);
});

test("ADMIN quarantine is restricted to the pinned disposable D1 and local preview", () => {
  assert.match(worker, /faneva-v2-disposable-47779880941-1/);
  assert.match(runner, /faneva-v2-disposable-47779880941-1/);
  assert.match(runner, /60017657-0fd2-43c7-89d4-cad3be6ebaec/);
  assert.match(roundtrip, /assert\.equal\(target\.databaseName, "faneva-v2-disposable-47779880941-1"/);
  assert.match(roundtrip, /assert\.equal\(target\.databaseId, "60017657-0fd2-43c7-89d4-cad3be6ebaec"/);
  assert.match(runner, /wrangler@4\.168\.0.*dev/);
  assert.doesNotMatch(runner, /wrangler.*deploy/i);
  assert.doesNotMatch(runner, /\b(?:INSERT|UPDATE|DELETE)\s+INTO?\b/i);
  assert.doesNotMatch(worker, /\bDELETE\s+FROM\b/i);
});

test("quarantine preflight validates migrations, audit chain, sessions, and retry state", () => {
  assert.match(runner, /readExpectedMigrationNames/);
  assert.match(runner, /verifyExistingMigratedSchema/);
  assert.match(runner, /verifySecurityAuditChain/);
  assert.match(runner, /foreign_key_check/);
  assert.match(runner, /ADMIN_QUARANTINE_NO_HISTORICAL_ADMIN_SAFE_BASELINE/);
  assert.match(runner, /ADMIN_QUARANTINE_NO_WRITE_REQUIRED/);
  assert.match(runner, /ADMIN_QUARANTINE_POST_WRITE_READBACK/);
  assert.match(runner, /rt_admin_/);
});

test("live quarantine step remains behind existing explicit dispatch and environment gates", () => {
  assert.match(workflow, /allow_live_writes == 'YES'/);
  assert.match(workflow, /allow_disposable_gerant_fixture == 'YES'/);
  assert.match(workflow, /allow_disposable_gerant_fixture:/);
  assert.doesNotMatch(workflow, /allow_disposable_admin_bootstrap/);
  assert.match(workflow, /environment: faneva-v2-staging/);
  assert.match(workflow, /Run guarded ADMIN quarantine/);
  assert.match(workflow, /node scripts\/disposable-admin-disable-preview\.mjs/);
});


test("temporary Wrangler vars use a real newline for the quarantine token", () => {
  const token = "a".repeat(64);
  const original = '[vars]\nFANEVA_ENVIRONMENT = "staging"\n';
  const config = injectQuarantineToken(original, token);
  assert.ok(config.includes('FANEVA_ENVIRONMENT = "staging"\nDISPOSABLE_ADMIN_DISABLE_TOKEN = "' + token + '"'));
  assert.equal(config.split("\n").filter(line => line.startsWith("DISPOSABLE_ADMIN_DISABLE_TOKEN = ")).length, 1);
  assert.doesNotMatch(config, /\\nDISPOSABLE_ADMIN_DISABLE_TOKEN/);
  assert.throws(() => injectQuarantineToken(original, "not-a-token"), /64/);
  assert.throws(() => injectQuarantineToken(original + 'DISPOSABLE_ADMIN_DISABLE_TOKEN = "existing"\n', token),
    /must not already exist/);
});

test("ADMIN quarantine revokes expired but still-unrevoked sessions when device keys remain valid", () => {
  assert.match(runner, /Expired sessions are still unrevoked credentials and must be quarantined/);
  assert.match(runner, /Number\.isSafeInteger\(Number\(row\.expires_at\)\) && Number\(row\.expires_at\) > 0/);
  assert.doesNotMatch(runner, /assert\.ok\(Number\(row\.expires_at\) > now\)/);
  assert.match(worker, /AS revocable FROM auth_sessions s LEFT JOIN device_registry d/);
  assert.match(worker, /d\.status='ACTIVE' AND s\.device_key_version=d\.key_version/);
  assert.doesNotMatch(worker, /s\.expires_at>\?/);
  assert.match(runner, /expectedSessionCount = sessions\.results\.length/);
  assert.match(runner, /result\.sessionsRevoked, expectedSessionCount/);
  assert.doesNotMatch(runner, /result\.sessionsRevoked, sessions\.results\.length/);
});

test("ADMIN quarantine defines its audit timestamp before constructing the atomic audit event", () => {
  const performStart = worker.indexOf("async function perform(db)");
  const timestamp = worker.indexOf("const now = Math.floor(Date.now() / 1000);", performStart);
  const auditEvent = worker.indexOf("const occurredAt=now", performStart);
  assert.ok(performStart >= 0 && timestamp > performStart && auditEvent > timestamp);
  assert.match(worker, /ATOMIC_BATCH_RESULT_INVALID/);
  assert.match(worker, /AUDIT_CHAIN_READBACK_FAILED/);
});

test("ADMIN quarantine accepts zero unrevoked sessions but fails closed for missing or invalid device bindings", async () => {
  const runner = await readFile(new URL("./disposable-admin-disable-preview.mjs", import.meta.url), "utf8");
  const worker = await readFile(new URL("./disposable-admin-disable-preview-worker.mjs", import.meta.url), "utf8");
  assert.match(runner, /LEFT JOIN device_registry d ON d\.device_id=s\.device_id/);
  assert.match(runner, /sessions\.results\.length <= 5/);
  assert.doesNotMatch(runner, /sessions\.results\.length >= 1/);
  assert.match(worker, /LEFT JOIN device_registry d ON d\.device_id=s\.device_id/);
  assert.match(worker, /sessionCount<0/);
  assert.match(worker, /sessionState/);
  assert.match(worker, /revocable/);
});
