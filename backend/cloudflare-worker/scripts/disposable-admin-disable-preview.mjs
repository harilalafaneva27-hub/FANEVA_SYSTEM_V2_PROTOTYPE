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
const DB_NAME = "faneva-v2-disposable-47779880941-1";
const DB_ID = "60017657-0fd2-43c7-89d4-cad3be6ebaec";
const ADMIN_PRINCIPAL_ID_PIN = "usr_11b31593b8034784bd5ab330d91067a4";
const ADMIN_USERNAME_PIN = "rt_admin_fc45ef282054";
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
export function injectQuarantineToken(config, token) {
  assert.match(token, /^[a-f0-9]{64}$/);
  const environmentLine = 'FANEVA_ENVIRONMENT = "staging"';
  assert.equal(config.split(environmentLine).length - 1, 1,
    "Expected exactly one staging environment variable line");
  assert.doesNotMatch(config, /^DISPOSABLE_ADMIN_DISABLE_TOKEN\s*=/m,
    "Quarantine token must not already exist in Wrangler vars");
  const injected = config.replace(environmentLine,
    environmentLine + "\nDISPOSABLE_ADMIN_DISABLE_TOKEN = \"" + token + "\"");
  assert.ok(injected.includes(environmentLine + "\nDISPOSABLE_ADMIN_DISABLE_TOKEN = \"" + token + "\""),
    "Quarantine token must be placed on its own TOML line");
  assert.doesNotMatch(injected, /\\nDISPOSABLE_ADMIN_DISABLE_TOKEN/,
    "Wrangler TOML must not contain a literal backslash-n sequence");
  return injected;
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

  const principals = await query("SELECT principal_id,username_normalized,role,status FROM auth_principals WHERE role='ADMIN' ORDER BY created_at");
  assert.ok(principals.results.length <= 25, "Unexpected historical ADMIN cardinality; refusing mutation");
  const activeAdmins = principals.results.filter(row => row.status === "ACTIVE");
  let shouldMutate = false;
  let preservedActiveAdminId = null;
  let preservedSessionCount = 0;
  let expectedSessionCount = 0;
  const [quarantineAudit, recoveryAudit] = await Promise.all([
    query("SELECT event_type,outcome,metadata_json FROM security_audit_events WHERE event_type='ADMIN_TEST_PRINCIPAL_DISABLED' AND outcome='SUCCESS' ORDER BY sequence"),
    query("SELECT event_type,outcome,actor_principal_id,metadata_json FROM security_audit_events WHERE event_type='ADMIN_DEVICE_RECOVERY_COMPLETED' AND outcome='SUCCESS' ORDER BY sequence"),
  ]);
  const quarantinedIds = new Set();
  for (const event of quarantineAudit.results) {
    try {
      const metadata = JSON.parse(event.metadata_json);
      const id = metadata?.principalId ?? metadata?.targetPrincipalId;
      if (typeof id === "string") quarantinedIds.add(id);
    } catch {}
  }
  const now = Math.floor(Date.now() / 1000);
  if (principals.results.length === 0) {
    const [unrevoked, priorQuarantine] = await Promise.all([
      query("SELECT COUNT(*) AS count FROM auth_sessions s JOIN auth_principals p ON p.principal_id=s.principal_id WHERE p.role='ADMIN' AND s.revoked_at IS NULL"),
      query("SELECT COUNT(*) AS count FROM security_audit_events WHERE event_type='ADMIN_TEST_PRINCIPAL_DISABLED' AND outcome='SUCCESS'"),
    ]);
    assert.equal(Number(unrevoked.results[0]?.count), 0,
      "No historical ADMIN exists but unrevoked ADMIN sessions were found");
    assert.equal(Number(priorQuarantine.results[0]?.count), 0,
      "No historical ADMIN exists but prior ADMIN quarantine audit evidence remains");
    console.log("ADMIN_QUARANTINE_NO_HISTORICAL_ADMIN_SAFE_BASELINE=PASS");
  } else if (activeAdmins.length === 1) {
    const active = activeAdmins[0];
    const username = String(active.username_normalized ?? "");
    if (active.principal_id === ADMIN_PRINCIPAL_ID_PIN && username === ADMIN_USERNAME_PIN) {
      const sessions = await query(
        "SELECT s.expires_at,s.revoked_at,s.device_key_version,d.status AS device_status,d.key_version AS current_key_version FROM auth_sessions s LEFT JOIN device_registry d ON d.device_id=s.device_id WHERE s.principal_id=? AND s.revoked_at IS NULL ORDER BY s.created_at",
        [active.principal_id],
      );
      assert.ok(sessions.results.length <= 5,
        "Unexpected ADMIN session count; refusing mutation");
      // Expired sessions are still unrevoked credentials and must be quarantined.
      // Expiry does not make them safe to leave active; device/key integrity does.
      for (const row of sessions.results) {
        assert.ok(Number.isSafeInteger(Number(row.expires_at)) && Number(row.expires_at) > 0);
        assert.equal(row.device_status, "ACTIVE");
        assert.equal(Number(row.device_key_version), Number(row.current_key_version));
      }
      expectedSessionCount = sessions.results.length;
      shouldMutate = true;
    } else {
      const recovered = recoveryAudit.results.some(event => {
        if (event.actor_principal_id !== active.principal_id || event.outcome !== "SUCCESS") return false;
        try { return JSON.parse(event.metadata_json)?.targetStatus === "ACTIVE"; } catch { return false; }
      });
      assert.ok(recovered,
        "Unexpected ACTIVE ADMIN is not the pinned disposable target or a verified recovery principal");
      for (const principal of principals.results.filter(row => row.status === "DISABLED")) {
        assert.ok(quarantinedIds.has(principal.principal_id),
          "Disabled historical ADMIN lacks matching successful quarantine audit evidence");
      }
      const sessions = await query(
        "SELECT s.expires_at,s.revoked_at,s.device_key_version,d.status AS device_status,d.key_version AS current_key_version FROM auth_sessions s LEFT JOIN device_registry d ON d.device_id=s.device_id WHERE s.principal_id=? AND s.revoked_at IS NULL ORDER BY s.created_at",
        [active.principal_id],
      );
      assert.ok(sessions.results.length <= 5, "Unexpected recovered ADMIN session count; manual review required");
      for (const row of sessions.results) {
        assert.ok(Number.isSafeInteger(Number(row.expires_at)) && Number(row.expires_at) > 0);
        assert.equal(row.device_status, "ACTIVE");
        assert.equal(Number(row.device_key_version), Number(row.current_key_version));
      }
      preservedActiveAdminId = active.principal_id;
      preservedSessionCount = sessions.results.length;
      console.log("ADMIN_QUARANTINE_VERIFIED_RECOVERY_PRESERVED=PASS");
    }
  } else {
    assert.equal(activeAdmins.length, 0, "Multiple ACTIVE ADMIN principals; refusing mutation");
    assert.ok(principals.results.every(row => row.status === "DISABLED"),
      "Unexpected ADMIN status; refusing mutation");
    const unrevoked = await query("SELECT COUNT(*) AS count FROM auth_sessions s JOIN auth_principals p ON p.principal_id=s.principal_id WHERE p.role='ADMIN' AND s.revoked_at IS NULL");
    assert.equal(Number(unrevoked.results[0]?.count), 0,
      "Disabled ADMIN still has unrevoked sessions");
    for (const principal of principals.results) {
      assert.ok(quarantinedIds.has(principal.principal_id),
        "Disabled historical ADMIN lacks matching successful quarantine audit evidence");
    }
  }
  const [events, head, fk] = await Promise.all([
    query("SELECT sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash FROM security_audit_events ORDER BY sequence"),
    query("SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1"),
    query("PRAGMA foreign_key_check"),
  ]);
  const auditBefore = verifySecurityAuditChain(events.results, head.results);
  assert.equal(fk.results.length, 0);
  console.log("ADMIN_QUARANTINE_AUTH_AND_AUDIT_PREFLIGHT=PASS");
  if (!shouldMutate) console.log("ADMIN_QUARANTINE_NO_WRITE_REQUIRED=PASS");

  const runId = randomBytes(12).toString("hex");
  const token = randomBytes(32).toString("hex");
  const configPath = resolve(`.wrangler-admin-quarantine-${runId}.toml`);
  let child = null;
  let output = "";
  let expectedAuditEventCount = auditBefore.eventCount;
  try {
    if (shouldMutate) {
      expectedAuditEventCount += 1;
    const original = await readFile("wrangler.toml", "utf8");
    const config = injectQuarantineToken(temporaryConfig(original), token);
    await writeFile(configPath, config, { mode: 0o600 });
    child = spawn("npx", ["--yes", "wrangler@4.168.0", "dev", "--ip", "127.0.0.1",
      "--port", String(PORT), "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: {
        ...createWranglerLocalPreviewEnv(process.env),
        FANEVA_ENVIRONMENT: "staging",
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
    assert.equal(result.sessionsRevoked, expectedSessionCount);
    assert.equal(result.foreignKeyViolations, 0);
    console.log("ADMIN_QUARANTINE_ATOMIC_RESULT=PASS");
    console.log("ADMIN_QUARANTINE_SESSIONS_REVOKED=" + result.sessionsRevoked);
    console.log("ADMIN_QUARANTINE_AUDIT_CHAIN_VERIFIED=" + result.auditEventsVerified);
    assert.equal(result.alreadyDisabled, false);
    assert.equal(result.auditEventAppended, 1);
    } else {
      console.log("ADMIN_QUARANTINE_IDEMPOTENT_RETRY=PASS");
    }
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
    query("SELECT role,status FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE' ORDER BY role,status"),
    query("SELECT COUNT(*) AS count FROM auth_sessions s JOIN auth_principals p ON p.principal_id=s.principal_id WHERE p.role='ADMIN' AND s.revoked_at IS NULL"),
    query("SELECT sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash FROM security_audit_events ORDER BY sequence"),
    query("SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1"),
    query("PRAGMA foreign_key_check"),
  ]);
  assert.equal(afterPrincipal.results.length, preservedActiveAdminId ? 1 : 0,
    "Unexpected ACTIVE ADMIN count after guarded quarantine decision");
  if (preservedActiveAdminId) {
    assert.equal(afterPrincipal.results[0].status, "ACTIVE");
    const identityAfter = await query(
      "SELECT principal_id FROM auth_principals WHERE principal_id=? AND role='ADMIN' AND status='ACTIVE'",
      [preservedActiveAdminId],
    );
    assert.equal(identityAfter.results.length, 1, "Verified recovered ADMIN was not preserved");
  }
  assert.equal(Number(afterSessions.results[0].count), preservedSessionCount,
    "Unexpected change to unrevoked ADMIN sessions during quarantine preflight");
  assert.equal(afterEvents.results.length, expectedAuditEventCount);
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
