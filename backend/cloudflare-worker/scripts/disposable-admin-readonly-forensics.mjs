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

export function buildAdminStatusSummaryQuery() {
  return "SELECT status,COUNT(*) AS admin_count FROM auth_principals WHERE role='ADMIN' GROUP BY status ORDER BY status";
}

export function buildAdminSessionForensicsQuery() {
  // Aggregate by status only: no principal identifiers leave D1.
  // COUNT(s.principal_id) avoids counting the preserved LEFT JOIN parent row.
  return "SELECT p.status,COUNT(s.principal_id) AS unrevoked_sessions FROM auth_principals p LEFT JOIN auth_sessions s ON s.principal_id=p.principal_id AND s.revoked_at IS NULL WHERE p.role='ADMIN' GROUP BY p.status ORDER BY p.status";
}

export function buildQuarantineAuditSummaryQuery() {
  return "SELECT event_type,outcome,COUNT(*) AS event_count FROM security_audit_events WHERE event_type='ADMIN_TEST_PRINCIPAL_DISABLED' GROUP BY event_type,outcome ORDER BY outcome";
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

  const adminsByStatus = await select(buildAdminStatusSummaryQuery());
  const sessionsByStatus = await select(buildAdminSessionForensicsQuery());
  const quarantineEvents = await select(buildQuarantineAuditSummaryQuery());

  const adminCount = adminsByStatus.reduce((sum, row) => sum + Number(row.admin_count), 0);
  const activeAdminCount = adminsByStatus
    .filter(row => String(row.status).toUpperCase() === "ACTIVE")
    .reduce((sum, row) => sum + Number(row.admin_count), 0);
  const unrevokedSessionCount = sessionsByStatus
    .reduce((sum, row) => sum + Number(row.unrevoked_sessions), 0);

  console.log("ADMIN_FORENSIC_READ_ONLY=PASS");
  console.log("ADMIN_FORENSIC_SUMMARY=" + JSON.stringify({
    databaseName: DATABASE_NAME,
    databaseId: DATABASE_ID,
    adminCount,
    activeAdminCount,
    adminsByStatus,
    sessionsByStatus,
    unrevokedSessionCount,
    quarantineEvents,
    readOnly: true,
    identifiersAndSecretsOmitted: true,
  }));
  console.log("ADMIN_FORENSIC_RESULT=SUCCESS");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
