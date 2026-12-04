import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const worker = await readFile(new URL("./disposable-admin-disable-preview-worker.mjs", import.meta.url), "utf8");
const runner = await readFile(new URL("./disposable-admin-disable-preview.mjs", import.meta.url), "utf8");
const workflow = await readFile(new URL("../../../.github/workflows/disposable-d1-append-only-roundtrip.yml", import.meta.url), "utf8");

test("ADMIN quarantine uses one atomic D1 batch for principal, sessions, and audit", () => {
  assert.match(worker, /db\.batch\(\[disable,revoke,append\]\)/);
  assert.match(worker, /role='ADMIN' AND status='ACTIVE'/);
  assert.match(worker, /username!=="admin" && !\/\^rt_admin_/);
  assert.match(worker, /changes\(\)=1/);
  assert.match(worker, /CASE WHEN changes\(\)=\?6/);
  assert.match(worker, /SECURITY-AUDIT/);
  assert.match(worker, /triggers abort the D1 batch|append-only/i);
  assert.match(worker, /PRAGMA foreign_key_check/);
});

test("ADMIN quarantine is restricted to the pinned disposable D1 and local preview", () => {
  assert.match(worker, /faneva-v2-disposable-46154399479-1/);
  assert.match(runner, /faneva-v2-disposable-46154399479-1/);
  assert.match(runner, /6ea4e62c-d611-4217-a198-bb88d276b1e9/);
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
  assert.match(runner, /ADMIN_QUARANTINE_ALREADY_SAFE_TO_RETRY/);
  assert.match(runner, /ADMIN_QUARANTINE_POST_WRITE_READBACK/);
  assert.match(runner, /rt_admin_/);
});

test("live quarantine step remains behind existing explicit dispatch and environment gates", () => {
  assert.match(workflow, /allow_live_writes == 'YES'/);
  assert.match(workflow, /allow_disposable_admin_bootstrap == 'YES'/);
  assert.match(workflow, /environment: faneva-v2-staging/);
  assert.match(workflow, /Run guarded ADMIN quarantine/);
  assert.match(workflow, /node scripts\/disposable-admin-disable-preview\.mjs/);
});
