import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const script = await readFile(new URL("./audit-disposable-46154399479-auth-forensics.mjs", import.meta.url), "utf8");

test("forensic audit is restricted to SELECT and one statement", () => {
  assert.match(script, /^\s*import/m);
  assert.match(script, /\^SELECT\\b/i);
  assert.match(script, /rejected multiple SQL statements/);
});

test("forensic audit never selects credential or cryptographic secret fields", () => {
  for (const forbidden of [
    "password_hash", "password_salt_b64url", "token_sha256_hex",
    "public_key_spki_b64url", "code_sha256_hex", "throttle_key_sha256",
  ]) {
    assert.ok(!script.includes(forbidden), `Forbidden secret field referenced: ${forbidden}`);
  }
});

test("forensic audit allows bounded principal counts and stops on excessive volume", () => {
  assert.match(script, /principals\.length <= 10/);
  assert.doesNotMatch(script, /assert\.ok\(principals\.length <= 1,\s*"Unexpected multiple auth principals in approved disposable D1"\)/);
  assert.match(script, /Unexpected principal volume; stop and inspect manually/);
});

test("forensic audit reports only sanitized auth, device, session and grant state", () => {
  for (const marker of [
    "AUTH_FORENSIC_READ_ONLY=PASS",
    "AUTH_FORENSIC_SUMMARY=",
    "AUTH_FORENSIC_RESULT=SUCCESS",
    "secretsExcluded: true",
    "readOnly: true",
  ]) {
    assert.ok(script.includes(marker), `Missing safe audit marker: ${marker}`);
  }
});

test("forensic audit columns are present in the checked-in D1 migrations", async () => {
  const migrationPaths = [
    "../migrations/0001_device_registry.sql",
    "../migrations/0002_owner_bootstrap_sessions.sql",
    "../migrations/0004_auth_credential_hardening.sql",
  ];
  const migrations = (await Promise.all(migrationPaths.map(path =>
    readFile(new URL(path, import.meta.url), "utf8")
  ))).join("\\n");

  for (const fragment of [
    "CREATE TABLE IF NOT EXISTS device_registry",
    "key_algorithm TEXT NOT NULL",
    "key_version INTEGER NOT NULL",
    "CREATE TABLE IF NOT EXISTS auth_principals",
    "role TEXT NOT NULL",
    "CREATE TABLE IF NOT EXISTS auth_sessions",
    "last_seen_at INTEGER",
    "device_key_version INTEGER NOT NULL",
    "CREATE TABLE IF NOT EXISTS auth_store_grants",
    "store_id TEXT NOT NULL",
    "CREATE TABLE IF NOT EXISTS owner_bootstrap",
    "failed_attempts INTEGER NOT NULL",
    "consumed_by_principal_id TEXT",
    "ALTER TABLE auth_principals ADD COLUMN locked_until INTEGER",
  ]) {
    assert.ok(migrations.includes(fragment), `Migration schema is missing: ${fragment}`);
  }
  assert.match(script, /s\.device_key_version AS session_key_version/);
  assert.match(script, /d\.key_version AS current_device_key_version/);
});
