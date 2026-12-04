import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createWranglerLocalPreviewEnv,
  readExpectedMigrationNames,
  readExpectedSchemaObjects,
  redactWranglerPreviewOutput,
  validateInputs,
  verifyExistingMigratedSchema,
  verifySecurityAuditChain,
} from "./disposable-staging-d1-append-only-roundtrip.mjs";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID_PIN = "b348dbb1c44604771fe12727de99b560";
const DB_NAME = "faneva-v2-disposable-46154399479-1";
const DB_ID = "6ea4e62c-d611-4217-a198-bb88d276b1e9";
const PORT = 8788;
const URL = `http://127.0.0.1:${PORT}`;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Required protected environment value is missing: ${name}`);
  return value;
}
async function api(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    headers: {
      authorization: `Bearer ${required("CLOUDFLARE_API_TOKEN")}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) throw new Error(`CLOUDFLARE_API_HTTP_${response.status}`);
  return body.result;
}
async function query(sql, params = []) {
  assert.match(sql.trim(), /^SELECT\b|^PRAGMA\b/i);
  const result = await api(`/accounts/${ACCOUNT_ID_PIN}/d1/database/${DB_ID}/query`, {
    method: "POST",
    body: JSON.stringify({ sql, params: params.map(String) }),
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true,
    "D1 read-only preflight query failed");
  return result[0];
}
function temporaryConfig(original) {
  assert.equal((original.match(/^name\s*=\s*"[^"]+"\s*$/gm) ?? []).length, 1);
  assert.equal((original.match(/^main\s*=\s*"src\/index\.ts"\s*$/gm) ?? []).length, 1);
  assert.equal((original.match(/^\s*\[\[d1_databases\]\]\s*$/gm) ?? []).length, 1);
  assert.equal((original.match(/^\s*binding\s*=\s*"DB"\s*$/gm) ?? []).length, 1);
  assert.equal((original.match(/^\s*database_name\s*=\s*"[^"]+"\s*$/gm) ?? []).length, 1);
  assert.equal((original.match(/^\s*database_id\s*=\s*"[^"]+"\s*$/gm) ?? []).length, 1);
  assert.equal((original.match(/^\s*remote\s*=\s*(?:true|false)\s*$/gm) ?? []).length, 0);
  assert.match(original, /^name\s*=\s*"faneva-v2-staging-api"\s*$/m);
  assert.match(original, /^\s*database_name\s*=\s*"faneva-v2-staging-db"\s*$/m);
  assert.match(original, /^\s*database_id\s*=\s*"REPLACE_WITH_VERIFIED_STAGING_DATABASE_ID"\s*$/m);
  const output = original
    .replace(/^main\s*=\s*"src\/index\.ts"\s*$/m,
      'main = "scripts/disposable-admin-disable-preview-worker.mjs"')
    .replace(/^\s*database_name\s*=\s*"[^"]+"\s*$/m, `database_name = "${DB_NAME}"`)
    .replace(/^\s*database_id\s*=\s*"[^"]+"\s*$/m, `database_id = "${DB_ID}"`)
    .replace(/^\s*binding\s*=\s*"DB"\s*$/m, '$&\nremote = true');
  assert.match(output, /^main\s*=\s*"scripts\/disposable-admin-disable-preview-worker\.mjs"\s*$/m);
  assert.match(output, new RegExp(`database_name = "${DB_NAME}"`));
  assert.match(output, new RegExp(`database_id = "${DB_ID}"`));
  assert.doesNotMatch(output, /faneva-v2-staging-db|REPLACE_WITH_VERIFIED_STAGING_DATABASE_ID/);
  return output;
}
async function waitForPreview(child) {
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error("LOCAL_PREVIEW_EXITED");
    try {
      const response = await fetch(URL + "/health");
      const body = await response.json();
      if (response.status === 200 && body.environment === "disposable-admin-quarantine-preview") return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error("LOCAL_PREVIEW_HEALTH_TIMEOUT");
}
async function stopPreview(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {}
}

async function main() {
  const target = validateInputs({
    environment: required("INPUT_ENVIRONMENT"),
    databaseName: required("INPUT_DATABASE_NAME"),
    databaseId: required("INPUT_DATABASE_ID"),
    confirmDatabaseName: required("INPUT_CONFIRM_DATABASE_NAME"),
    confirmDatabaseId: required("INPUT_CONFIRM_DATABASE_ID"),
    allowLiveWrites: required("INPUT_ALLOW_LIVE_WRITES"),
  });
  assert.equal(target.databaseName, DB_NAME);
  assert.equal(target.databaseId, DB_ID);
  assert.equal(required("CLOUDFLARE_ACCOUNT_ID"), ACCOUNT_ID_PIN);
  createWranglerLocalPreviewEnv(process.env);

  const identity = await api(`/accounts/${ACCOUNT_ID_PIN}/d1/database/${DB_ID}`);
  assert.equal(identity.name, DB_NAME);
  assert.equal(identity.uuid, DB_ID);
  console.log("ADMIN_QUARANTINE_EXACT_D1_IDENTITY=PASS");

  // Read-only schema, migration, principal, session, audit-chain and FK gates.
  const schema = await query("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
  const visible = schema.results.filter(row => !String(row.name).startsWith("_cf_"));
  const migrationNames = await readExpectedMigrationNames();
  const history = await query("SELECT name FROM d1_migrations ORDER BY name");
  assert.deepEqual(history.results.map(row => row.name), migrationNames);
  const expectedSchema = await readExpectedSchemaObjects("migrations", migrationNames);
  verifyExistingMigratedSchema(visible, migrationNames, history.results, expectedSchema);
  console.log("ADMIN_QUARANTINE_SCHEMA_AND_MIGRATIONS=PASS");

  const principals = await query("SELECT role,status FROM auth_principals ORDER BY role,status");
  assert.equal(principals.results.length, 1, "Unexpected principal baseline; refusing mutation");
  assert.deepEqual(principals.results, [{ role: "ADMIN", status: "ACTIVE" }],
    "Expected exactly one ACTIVE ADMIN test principal");
  const now = Math.floor(Date.now() / 1000);
  const sessions = await query(
    "SELECT s.expires_at,s.revoked_at,s.device_key_version,d.status AS device_status,d.key_version AS current_key_version FROM auth_sessions s JOIN device_registry d ON d.device_id=s.device_id JOIN auth_principals p ON p.principal_id=s.principal_id WHERE p.role='ADMIN' AND p.status='ACTIVE' ORDER BY s.created_at",
  );
  assert.equal(sessions.results.length, 2, "Expected exactly two ADMIN sessions");
  for (const row of sessions.results) {
    assert.equal(row.revoked_at, null);
    assert.ok(Number(row.expires_at) > now);
    assert.equal(row.device_status, "ACTIVE");
    assert.equal(Number(row.device_key_version), Number(row.current_key_version));
  }
  const [events, head, fk] = await Promise.all([
    query("SELECT sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash FROM security_audit_events ORDER BY sequence"),
    query("SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1"),
    query("PRAGMA foreign_key_check"),
  ]);
  const auditBefore = verifySecurityAuditChain(events.results, head.results);
  assert.equal(fk.results.length, 0);
  console.log("ADMIN_QUARANTINE_AUTH_AND_AUDIT_PREFLIGHT=PASS");

  const runId = randomBytes(12).toString("hex");
  const token = randomBytes(32).toString("hex");
  const configPath = resolve(`.wrangler-admin-quarantine-${runId}.toml`);
  let child = null;
  let output = "";
  try {
    const original = await readFile("wrangler.toml", "utf8");
    await writeFile(configPath, temporaryConfig(original), { mode: 0o600 });
    child = spawn("npx", ["--yes", "wrangler@4.168.0", "dev", "--ip", "127.0.0.1",
      "--port", String(PORT), "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: {
        ...createWranglerLocalPreviewEnv(process.env),
        FANEVA_ENVIRONMENT: "staging",
        DISPOSABLE_ADMIN_DISABLE_TOKEN: token,
      },
    });
    child.stdout.on("data", chunk => { output = (output + chunk.toString()).slice(-8000); });
    child.stderr.on("data", chunk => { output = (output + chunk.toString()).slice(-8000); });
    await waitForPreview(child);
    console.log("ADMIN_QUARANTINE_LOCAL_PREVIEW_HEALTH=PASS");
    const response = await fetch(URL + "/__internal/disable-admin", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
    const result = await response.json().catch(() => ({}));
    assert.equal(response.status, 200, `Guarded ADMIN quarantine failed: ${result.error ?? "UNKNOWN"}`);
    assert.equal(result.ok, true);
    assert.equal(result.targetDatabase, DB_NAME);
    assert.equal(result.principalDisabled, 1);
    assert.equal(result.sessionsRevoked, 2);
    assert.equal(result.foreignKeyViolations, 0);
    console.log("ADMIN_QUARANTINE_ATOMIC_RESULT=PASS");
    console.log("ADMIN_QUARANTINE_SESSIONS_REVOKED=" + result.sessionsRevoked);
    console.log("ADMIN_QUARANTINE_AUDIT_CHAIN_VERIFIED=" + result.auditEventsVerified);
    if (result.alreadyDisabled) console.log("ADMIN_QUARANTINE_IDEMPOTENT_RETRY=PASS");
    else assert.equal(result.auditEventAppended, 1);
  } catch (error) {
    const safe = redactWranglerPreviewOutput(output, [
      process.env.CLOUDFLARE_API_TOKEN, process.env.CLOUDFLARE_REMOTE_PREVIEW_TOKEN,
      process.env.CLOUDFLARE_ACCOUNT_ID, token,
    ]);
    if (safe) console.error("ADMIN_QUARANTINE_PREVIEW_DIAGNOSTIC=" + JSON.stringify(safe));
    throw error;
  } finally {
    await stopPreview(child);
    await rm(configPath, { force: true });
  }

  const [afterPrincipal, afterSessions, afterEvents, afterHead, afterFk] = await Promise.all([
    query("SELECT role,status FROM auth_principals ORDER BY role,status"),
    query("SELECT COUNT(*) AS count FROM auth_sessions WHERE revoked_at IS NULL"),
    query("SELECT sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash FROM security_audit_events ORDER BY sequence"),
    query("SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1"),
    query("PRAGMA foreign_key_check"),
  ]);
  assert.deepEqual(afterPrincipal.results, [{ role: "ADMIN", status: "DISABLED" }]);
  assert.equal(Number(afterSessions.results[0].count), 0);
  assert.equal(afterEvents.results.length, auditBefore.eventCount + (afterEvents.results.some(row => row.event_type === "ADMIN_TEST_PRINCIPAL_DISABLED") ? 1 : 0));
  verifySecurityAuditChain(afterEvents.results, afterHead.results);
  assert.equal(afterFk.results.length, 0);
  console.log("ADMIN_QUARANTINE_POST_WRITE_READBACK=PASS");
  console.log("ADMIN_QUARANTINE_FOREIGN_KEY_CHECK=PASS");
  console.log("DISPOSABLE_ADMIN_QUARANTINE=SUCCESS");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : "Disposable ADMIN quarantine failed");
    process.exitCode = 1;
  });
}
