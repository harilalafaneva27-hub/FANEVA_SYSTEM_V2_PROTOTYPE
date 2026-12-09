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

export function buildAdminSessionForensicsQuery() {
  return "SELECT p.principal_id,COUNT(s.principal_id) AS unrevoked_count,SUM(CASE WHEN s.principal_id IS NOT NULL AND d.status='ACTIVE' AND s.device_key_version=d.key_version THEN 1 ELSE 0 END) AS active_matching_device_key_count FROM auth_principals p LEFT JOIN auth_sessions s ON s.principal_id=p.principal_id AND s.revoked_at IS NULL LEFT JOIN device_registry d ON d.device_id=s.device_id WHERE p.role='ADMIN' GROUP BY p.principal_id";
}

async function select(sql) {
  assert.match(sql, /^SELECT\b/i, "Only SELECT statements are permitted");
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

  const principals = await select(
    "SELECT principal_id,role,status FROM auth_principals WHERE role='ADMIN' ORDER BY created_at,principal_id");
  const sessions = await select(buildAdminSessionForensicsQuery());
  const events = await select(
    "SELECT event_type,outcome,metadata_json FROM security_audit_events WHERE event_type='ADMIN_TEST_PRINCIPAL_DISABLED' AND outcome='SUCCESS' ORDER BY sequence");

  assert.ok(principals.length <= 10, "More than 10 ADMIN rows: stop for manual investigation");
  const sessionCounts = new Map(sessions.map(row => [row.principal_id, {
    total: Number(row.unrevoked_count ?? 0),
    validDeviceKeys: Number(row.active_matching_device_key_count ?? 0),
  }]));
  const summaries = principals.map((principal, index) => {
    const matchingQuarantineEvent = events.some(event => {
      let metadata;
      try { metadata = JSON.parse(event.metadata_json); } catch { return false; }
      return metadata?.principalId === principal.principal_id ||
        metadata?.targetPrincipalId === principal.principal_id;
    });
    const count = sessionCounts.get(principal.principal_id) ?? { total: 0, validDeviceKeys: 0 };
    return {
      adminRecord: index + 1,
      role: principal.role,
      status: principal.status,
      unrevokedSessions: count.total,
      sessionsWithActiveMatchingDeviceKey: count.validDeviceKeys,
      matchingSuccessfulQuarantineAudit: matchingQuarantineEvent,
    };
  });

  console.log("ADMIN_FORENSIC_READ_ONLY=PASS");
  console.log("ADMIN_FORENSIC_SUMMARY=" + JSON.stringify({
    databaseName: DATABASE_NAME,
    databaseId: DATABASE_ID,
    adminCount: summaries.length,
    admins: summaries,
    successfulQuarantineAuditEventCount: events.length,
    readOnly: true,
    sensitiveIdentifiersAndSecretsOmitted: true,
  }));
  console.log("ADMIN_FORENSIC_RESULT=SUCCESS");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
