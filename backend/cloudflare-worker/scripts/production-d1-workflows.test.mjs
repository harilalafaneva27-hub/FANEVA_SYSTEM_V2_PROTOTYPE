import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const backup = readFileSync(new URL("../../../.github/workflows/production-d1-encrypted-backup.yml", import.meta.url), "utf8");
const migration = readFileSync(new URL("../../../.github/workflows/production-d1-initial-migrations.yml", import.meta.url), "utf8");
const create = readFileSync(new URL("../../../.github/workflows/production-d1-create.yml", import.meta.url), "utf8");
const deploy = readFileSync(new URL("../../../.github/workflows/production-worker-deploy.yml", import.meta.url), "utf8");

const forbiddenIds = [
  "60017657-0fd2-43c7-89d4-cad3be6ebaec",
  "db0a27e3-898c-4116-8730-7bd1da0a1a10",
];
const migrations = [
  "0001_device_registry.sql",
  "0002_owner_bootstrap_sessions.sql",
  "0003_authoritative_business_ledger.sql",
  "0004_auth_credential_hardening.sql",
  "0005_store_attributed_customer_ledger.sql",
  "0006_security_audit_chain.sql",
  "0007_auth_password_hash_iterations.sql",
  "0008_customer_store_accounts.sql",
  "0009_sync_mutation_store_scope.sql",
  "0010_admin_device_recovery.sql",
];

test("Production backup is manual, branch-scoped and least-privilege", () => {
  assert.match(backup, /workflow_dispatch:/);
  assert.match(backup, /if: github\.ref == 'refs\/heads\/prepare-production-worker-isolation-2026-12-15'/);
  assert.match(backup, /permissions:\s*\n\s+contents: read/);
  assert.match(backup, /CLOUDFLARE_PRODUCTION_D1_READ_TOKEN/);
  assert.match(backup, /CLOUDFLARE_PRODUCTION_D1_EXPORT_TOKEN/);
  assert.match(backup, /FANEVA_V2_PRODUCTION_BACKUP_PASSPHRASE/);
  assert.match(backup, /name == "faneva-v2-production-db"/);
  for (const id of forbiddenIds) assert.ok(backup.includes(id), "Backup must reject Staging and Disposable D1 IDs");
  assert.match(backup, /--symmetric --cipher-algo AES256/);
  assert.match(backup, /sha256sum --check SHA256SUMS/);
  assert.match(backup, /actions\/upload-artifact@v4/);
  assert.match(backup, /retention-days: 1/);
  assert.doesNotMatch(backup, /wrangler\s+deploy/);
  assert.doesNotMatch(backup, /migrations\s+apply/);
});

test("Production initial migrations require explicit confirmation and exact successful backup", () => {
  assert.match(migration, /workflow_dispatch:/);
  assert.match(migration, /if: github\.ref == 'refs\/heads\/prepare-production-worker-isolation-2026-12-15'/);
  assert.match(migration, /INITIALIZE_FANEVA_V2_PRODUCTION_D1/);
  assert.match(migration, /\.head_sha == \$sha/);
  assert.match(migration, /\.conclusion == "success"/);
  assert.match(migration, /production-d1-encrypted-backup\.yml/);
  assert.match(migration, /faneva-v2-production-d1-encrypted-backup-/);
  assert.match(migration, /SOURCE_SHA=\$GITHUB_SHA/);
  assert.match(migration, /PRODUCTION_D1_LIVE_STATE_MATCHES_ENCRYPTED_EMPTY_BACKUP=PASS/);
  assert.match(migration, /wrangler d1 migrations apply faneva-v2-production-db --remote/);
  for (const id of forbiddenIds) assert.ok(migration.includes(id), "Migration must reject Staging and Disposable D1 IDs");
  for (const file of migrations) assert.ok(migration.includes(file), "Missing exact migration file " + file);
  assert.match(migration, /FANEVA_PRODUCTION_MAINTENANCE_MODE = "true"/);
  assert.doesNotMatch(migration, /wrangler\s+deploy/);
});

test("Production D1 writes occur only after encrypted backup and pre-write live comparison", () => {
  const backupVerification = migration.indexOf("Verify artifact identity, checksum and AES256 decryption");
  const emptyCheck = migration.indexOf("Prove backup is a genuinely empty fresh D1");
  const liveCompare = migration.indexOf("Re-verify Production D1 identity and compare live D1 with encrypted empty backup");
  const apply = migration.indexOf("Apply initial Production D1 migrations 0001-0010");
  const postVerify = migration.indexOf("Verify exact migration baseline and required schema from fresh remote export");
  assert.ok(backupVerification >= 0 && emptyCheck > backupVerification);
  assert.ok(liveCompare > emptyCheck);
  assert.ok(apply > liveCompare);
  assert.ok(postVerify > apply);
});
