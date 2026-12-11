import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const DATABASE_NAME = "faneva-v2-disposable-47779880941-1";
const DATABASE_ID = "60017657-0fd2-43c7-89d4-cad3be6ebaec";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error("Missing required environment value: " + name);
  return value;
}

async function cfRequest(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    signal: AbortSignal.timeout(20000),
    headers: {
      authorization: "Bearer " + required("CLOUDFLARE_D1_READ_TOKEN"),
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const detail = Array.isArray(body.errors) ? body.errors.map(x => x.message ?? x.code).join("; ") : "";
    throw new Error("Cloudflare read request failed (HTTP " + response.status + ")" + (detail ? ": " + detail : ""));
  }
  return body.result;
}

export function buildDeviceStatusSummaryQuery() {
  return "SELECT status,COUNT(*) AS device_count FROM device_registry GROUP BY status ORDER BY status";
}

export function buildAdminSessionDeviceSummaryQuery() {
  return "SELECT p.status AS admin_status,d.status AS device_status,COUNT(s.session_id) AS valid_unrevoked_unexpired_sessions,SUM(CASE WHEN s.session_id IS NOT NULL AND d.status='ACTIVE' AND s.device_key_version=d.key_version THEN 1 ELSE 0 END) AS active_matching_key_sessions,SUM(CASE WHEN s.session_id IS NOT NULL AND d.device_id IS NULL THEN 1 ELSE 0 END) AS sessions_missing_device_record,SUM(CASE WHEN s.session_id IS NOT NULL AND d.status='ACTIVE' AND s.device_key_version<>d.key_version THEN 1 ELSE 0 END) AS active_key_version_mismatches FROM auth_principals p LEFT JOIN auth_sessions s ON s.principal_id=p.principal_id AND s.revoked_at IS NULL AND s.expires_at>unixepoch() LEFT JOIN device_registry d ON d.device_id=s.device_id WHERE p.role='ADMIN' GROUP BY p.status,d.status ORDER BY p.status,d.status";
}

async function select(sql) {
  assert.match(sql, /^SELECT\\b/i, "Only SELECT statements are permitted");
  assert.ok(!sql.includes(";"), "Multiple SQL statements are forbidden");
  const result = await cfRequest("/accounts/" + ACCOUNT_ID + "/d1/database/" + DATABASE_ID + "/query", {
    method: "POST",
    body: JSON.stringify({ sql, params: [] }),
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true,
    "D1 query did not return one successful result");
  const meta = result[0].meta ?? {};
  assert.equal(Number(meta.rows_written ?? 0), 0, "Read-only query reported writes");
  assert.notEqual(meta.changed_db, true, "Read-only query reported database changes");
  return result[0].results ?? [];
}

async function main() {
  assert.equal(required("INPUT_ENVIRONMENT"), "staging");
  assert.equal(required("INPUT_DATABASE_NAME"), DATABASE_NAME);
  assert.equal(required("INPUT_DATABASE_ID"), DATABASE_ID);
  assert.equal(required("INPUT_CONFIRM_DATABASE_NAME"), DATABASE_NAME);
  assert.equal(required("INPUT_CONFIRM_DATABASE_ID"), DATABASE_ID);
  assert.match(ACCOUNT_ID ?? "", /^[0-9a-f]{32}$/i);

  const identity = await cfRequest("/accounts/" + ACCOUNT_ID + "/d1/database/" + DATABASE_ID);
  assert.equal(identity.name, DATABASE_NAME, "Database name mismatch");
  assert.equal(identity.uuid, DATABASE_ID, "Database UUID mismatch");
  console.log("EXACT_DISPOSABLE_D1_IDENTITY=PASS");

  const devicesByStatus = await select(buildDeviceStatusSummaryQuery());
  const adminSessionsByDeviceStatus = await select(buildAdminSessionDeviceSummaryQuery());
  const deviceCounts = Object.fromEntries(devicesByStatus.map(row => [String(row.status), Number(row.device_count)]));
  const totalDevices = devicesByStatus.reduce((sum, row) => sum + Number(row.device_count), 0);
  const totalAdminSessions = adminSessionsByDeviceStatus.reduce((sum, row) => sum + Number(row.valid_unrevoked_unexpired_sessions), 0);
  const activeMatchingKeySessions = adminSessionsByDeviceStatus.reduce((sum, row) => sum + Number(row.active_matching_key_sessions ?? 0), 0);
  const missingDeviceSessions = adminSessionsByDeviceStatus.reduce((sum, row) => sum + Number(row.sessions_missing_device_record ?? 0), 0);
  const keyMismatches = adminSessionsByDeviceStatus.reduce((sum, row) => sum + Number(row.active_key_version_mismatches ?? 0), 0);

  console.log("DEVICE_AUTH_READ_ONLY=PASS");
  console.log("DEVICE_AUTH_SUMMARY=" + JSON.stringify({
    databaseName: DATABASE_NAME,
    databaseId: DATABASE_ID,
    deviceCounts,
    totalDevices,
    adminSessionsByDeviceStatus,
    totalValidUnrevokedUnexpiredAdminSessions: totalAdminSessions,
    activeMatchingKeyAdminSessions: activeMatchingKeySessions,
    adminSessionsMissingDeviceRecord: missingDeviceSessions,
    activeDeviceKeyVersionMismatches: keyMismatches,
    identifiersAndSecretsOmitted: true,
    readOnly: true,
  }));
  console.log("DEVICE_AUTH_RESULT=SUCCESS");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
