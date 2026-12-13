import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const D1_TOKEN = process.env.CLOUDFLARE_D1_READ_TOKEN;
const WORKER_TOKEN = process.env.CLOUDFLARE_WORKER_READ_TOKEN;
const EXPECTED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const DB_ID = "db0a27e3-898c-4116-8730-7bd1da0a1a10";
const DB_NAME = "faneva-v2-staging-db";
const WORKER = "faneva-v2-staging-api";

async function api(path, token) {
  const response = await fetch(API + path, {
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  });
  const body = await response.json().catch(() => ({}));
  assert.ok(response.ok && body.success === true, `Cloudflare API failed for ${path}`);
  return body;
}

async function select(sql, params = []) {
  assert.match(sql, /^SELECT\b/i, "Only SELECT statements are permitted");
  assert.ok(!sql.includes(";"), "Multiple SQL statements are forbidden");
  const response = await fetch(`${API}/accounts/${ACCOUNT_ID}/d1/database/${DB_ID}/query`, {
    method: "POST",
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + D1_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const body = await response.json().catch(() => ({}));
  assert.ok(response.ok && body.success === true && body.result?.length === 1 &&
    body.result[0].success === true, "D1 SELECT failed");
  const result = body.result[0];
  assert.equal(Number(result.meta?.rows_written ?? 0), 0, "Read-only query reported writes");
  assert.notEqual(result.meta?.changed_db, true, "Read-only query reported database changes");
  return result.results ?? [];
}

export function classifySession(session, device, now) {
  if (session.revoked_at != null) return "REVOKED";
  if (Number(session.expires_at) <= now) return "EXPIRED";
  if (!device) return "DEVICE_RECORD_MISSING";
  if (device.status !== "ACTIVE" || device.enrolled_at == null || device.revoked_at != null)
    return "DEVICE_NOT_ACTIVE";
  return "ACTIVE";
}

async function main() {
  assert.equal(ACCOUNT_ID, EXPECTED_ACCOUNT_ID, "Unexpected Cloudflare account");
  assert.ok(D1_TOKEN && WORKER_TOKEN, "Read-only credentials are required");

  const dbs = await api(`/accounts/${ACCOUNT_ID}/d1/database?page=1&per_page=100`, D1_TOKEN);
  const db = (dbs.result ?? []).find(row => row.uuid === DB_ID);
  assert.ok(db && db.name === DB_NAME, "Main Staging D1 identity mismatch");

  const workers = await api(`/accounts/${ACCOUNT_ID}/workers/scripts`, WORKER_TOKEN);
  assert.ok((workers.result ?? []).some(row => row.id === WORKER), "Main Staging Worker missing");
  const settings = await api(`/accounts/${ACCOUNT_ID}/workers/scripts/${encodeURIComponent(WORKER)}/settings`, WORKER_TOKEN);
  assert.equal((settings.result?.bindings ?? []).filter(row =>
    row.type === "d1" && row.name === "DB" && row.id === DB_ID).length, 1,
    "Main Staging Worker DB binding mismatch");

  const admins = await select(
    "SELECT principal_id,status,created_by_bootstrap_id FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE'");
  assert.equal(admins.length, 1, "Expected exactly one ACTIVE ADMIN; stop for manual review");
  const admin = admins[0];

  const sessions = await select(
    "SELECT session_id,device_id,created_at,expires_at,revoked_at FROM auth_sessions WHERE principal_id=? ORDER BY created_at",
    [admin.principal_id]);
  const deviceIds = [...new Set(sessions.map(row => row.device_id))];
  let devices = [];
  if (deviceIds.length) {
    const marks = deviceIds.map(() => "?").join(",");
    devices = await select(
      `SELECT device_id,status,key_version,enrolled_at,revoked_at FROM device_registry WHERE device_id IN (${marks})`,
      deviceIds);
  }
  const deviceMap = new Map(devices.map(row => [row.device_id, row]));
  const relatedDeviceStatusCounts = Object.fromEntries(["ACTIVE", "PENDING", "REVOKED"].map(
    status => [status, devices.filter(row => row.status === status).length]));
  const deviceRegistryStatusRows = await select(
    "SELECT status,COUNT(*) AS total FROM device_registry GROUP BY status ORDER BY status");
  const deviceRegistryStatusCounts = Object.fromEntries(
    ["ACTIVE", "PENDING", "REVOKED"].map(status => [
      status, Number(deviceRegistryStatusRows.find(row => row.status === status)?.total ?? 0),
    ]));
  const now = Math.floor(Date.now() / 1000);
  const sessionStates = sessions.map(row => classifySession(row, deviceMap.get(row.device_id), now));
  const sessionCounts = Object.fromEntries(
    [...new Set(["ACTIVE","EXPIRED","REVOKED","DEVICE_NOT_ACTIVE","DEVICE_RECORD_MISSING"])].map(
      state => [state, sessionStates.filter(value => value === state).length]));

  const challenges = await select(
    "SELECT status,expires_at,failed_attempts,consumed_at FROM admin_device_recovery_challenges WHERE principal_id=? ORDER BY issued_at",
    [admin.principal_id]);
  const challengeSummary = {
    total: challenges.length,
    issued: challenges.filter(row => row.status === "ISSUED").length,
    issuedExpired: challenges.filter(row => row.status === "ISSUED" && Number(row.expires_at) <= now).length,
    consumed: challenges.filter(row => row.status === "CONSUMED" && row.consumed_at != null).length,
    locked: challenges.filter(row => row.status === "LOCKED").length,
    failedAttemptsTotal: challenges.reduce((sum, row) => sum + Number(row.failed_attempts), 0),
  };

  const events = await select(
    "SELECT event_type,outcome,COUNT(*) AS total FROM security_audit_events WHERE actor_principal_id=? AND event_type IN ('ADMIN_DEVICE_RECOVERY_COMPLETED','DEVICE_ENROLLMENT_REQUESTED','DEVICE_ENROLLMENT_APPROVED','DEVICE_REVOKED') GROUP BY event_type,outcome ORDER BY event_type,outcome",
    [admin.principal_id]);

  const report = {
    target: { database: DB_NAME, databaseId: DB_ID, worker: WORKER, binding: "DB" },
    activeAdminCount: admins.length,
    session: { total: sessions.length, states: sessionCounts },
    relatedDeviceRecords: devices.length,
    adminSessionLinkedDeviceStatusCounts: relatedDeviceStatusCounts,
    allDeviceRegistryStatusCounts: deviceRegistryStatusCounts,
    recoveryChallenges: challengeSummary,
    recoveryAndDeviceAuditEvents: events.map(row => ({
      eventType: row.event_type, outcome: row.outcome, count: Number(row.total),
    })),
    safety: {
      mode: "READ_ONLY_SELECT_ONLY",
      d1Writes: 0,
      migrationsApplied: false,
      workerDeployments: false,
      secretsOrCredentialHashesRead: false,
      rawTokensOrRecoveryCodesRead: false,
      principalAndDeviceIdentifiersOmitted: true,
    },
  };
  console.log("MAIN_STAGING_ADMIN_SESSION_FORENSICS_JSON=" + JSON.stringify(report));
  console.log("MAIN_STAGING_ADMIN_SESSION_FORENSICS=SUCCESS");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error instanceof Error ? error.message : "AUDIT_FAILED"); process.exitCode = 1; });
}
