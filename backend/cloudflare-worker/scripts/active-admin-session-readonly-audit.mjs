import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const DATABASE_NAME = "faneva-v2-disposable-46154399479-1";
const DATABASE_ID = "6ea4e62c-d611-4217-a198-bb88d276b1e9";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment value: ${name}`);
  return value;
}

async function cfRequest(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    signal: AbortSignal.timeout(20000),
    headers: {
      authorization: `Bearer ${required("CLOUDFLARE_D1_READ_TOKEN")}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const detail = Array.isArray(body.errors) ? body.errors.map(x => x.message ?? x.code).join("; ") : "";
    throw new Error(`Cloudflare read request failed (HTTP ${response.status})${detail ? ": " + detail : ""}`);
  }
  return body.result;
}

async function select(sql, params = []) {
  assert.match(sql, /^SELECT\b/i, "Only SELECT statements are permitted");
  assert.ok(!sql.includes(";"), "Multiple SQL statements are forbidden");
  const result = await cfRequest(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`, {
    method: "POST",
    body: JSON.stringify({ sql, params }),
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true,
    "D1 query did not return one successful result");
  const meta = result[0].meta ?? {};
  assert.equal(Number(meta.rows_written ?? 0), 0, "Read-only query reported writes");
  assert.notEqual(meta.changed_db, true, "Read-only query reported database changes");
  return result[0].results ?? [];
}

export function sanitizeMetadata(raw) {
  let value;
  try { value = JSON.parse(raw); } catch { return { parseable: false }; }
  const allowed = ["reason", "source", "operation", "status", "targetStatus",
    "actorRole", "targetRole", "bootstrapStatus", "deviceStatus"];
  const summary = {};
  for (const key of allowed) {
    const item = value?.[key];
    if (typeof item === "string" && item.length <= 80) summary[key] = item;
  }
  return { parseable: true, fields: summary };
}

export function classifySession({ revoked_at, expires_at }, nowSeconds) {
  if (revoked_at !== null && revoked_at !== undefined) return "REVOKED";
  if (Number(expires_at) <= nowSeconds) return "EXPIRED";
  return "ACTIVE";
}

async function main() {
  assert.equal(required("INPUT_ENVIRONMENT"), "staging");
  assert.equal(required("INPUT_DATABASE_NAME"), DATABASE_NAME);
  assert.equal(required("INPUT_DATABASE_ID"), DATABASE_ID);
  assert.equal(required("INPUT_CONFIRM_DATABASE_NAME"), DATABASE_NAME);
  assert.equal(required("INPUT_CONFIRM_DATABASE_ID"), DATABASE_ID);
  assert.match(ACCOUNT_ID ?? "", /^[0-9a-f]{32}$/i);

  const identity = await cfRequest(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}`);
  assert.equal(identity.name, DATABASE_NAME, "Database name mismatch");
  assert.equal(identity.uuid, DATABASE_ID, "Database UUID mismatch");
  console.log("EXACT_DISPOSABLE_D1_IDENTITY=PASS");

  const admins = await select(
    "SELECT principal_id,status,created_at,created_by_bootstrap_id FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE' ORDER BY created_at");
  assert.equal(admins.length, 1, "Expected exactly one ACTIVE ADMIN; stop for manual investigation");
  const admin = admins[0];

  const sessions = await select(
    "SELECT session_id,device_id,created_at,expires_at,revoked_at,last_seen_at,device_key_version FROM auth_sessions WHERE principal_id=? ORDER BY created_at",
    [admin.principal_id]);
  const deviceIds = [...new Set(sessions.map(row => row.device_id))];
  let devices = [];
  if (deviceIds.length) {
    const marks = deviceIds.map(() => "?").join(",");
    devices = await select(
      `SELECT device_id,status,key_version,enrolled_at,revoked_at,created_at FROM device_registry WHERE device_id IN (${marks})`,
      deviceIds);
  }

  let bootstrap = [];
  if (admin.created_by_bootstrap_id) {
    bootstrap = await select(
      "SELECT status,issued_at,expires_at,consumed_at FROM owner_bootstrap WHERE bootstrap_id=?",
      [admin.created_by_bootstrap_id]);
  }

  const deviceMarks = deviceIds.map(() => "?").join(",");
  const eventWhere = deviceIds.length
    ? `actor_principal_id=? OR actor_device_id IN (${deviceMarks}) OR target_device_id IN (${deviceMarks})`
    : "actor_principal_id=?";
  const eventParams = deviceIds.length
    ? [admin.principal_id, ...deviceIds, ...deviceIds]
    : [admin.principal_id];
  const events = await select(
    `SELECT event_type,occurred_at,outcome,actor_principal_id,actor_device_id,target_device_id,metadata_json FROM security_audit_events WHERE ${eventWhere} ORDER BY sequence`,
    eventParams);

  const now = Math.floor(Date.now() / 1000);
  const deviceById = new Map(devices.map(device => [device.device_id, device]));
  const sessionSummary = sessions.map(session => {
    const device = deviceById.get(session.device_id);
    return {
      state: classifySession(session, now),
      createdAt: Number(session.created_at),
      expiresAt: Number(session.expires_at),
      lastSeenAt: session.last_seen_at == null ? null : Number(session.last_seen_at),
      sessionKeyVersion: Number(session.device_key_version),
      device: device ? {
        state: device.status,
        keyVersion: Number(device.key_version),
        enrolled: device.enrolled_at != null,
        revoked: device.revoked_at != null,
      } : { state: "MISSING_DEVICE_RECORD" },
      deviceKeyVersionMismatch: device ? Number(session.device_key_version) !== Number(device.key_version) : null,
    };
  });

  const eventSummary = events.map(event => ({
    type: event.event_type,
    outcome: event.outcome,
    occurredAt: Number(event.occurred_at),
    actorIsActiveAdmin: event.actor_principal_id === admin.principal_id,
    actorDeviceMatchesSession: event.actor_device_id != null && deviceIds.includes(event.actor_device_id),
    targetDeviceMatchesSession: event.target_device_id != null && deviceIds.includes(event.target_device_id),
    metadata: sanitizeMetadata(event.metadata_json),
  }));

  const counts = Object.fromEntries(["ACTIVE","EXPIRED","REVOKED"].map(state =>
    [state, sessionSummary.filter(session => session.state === state).length]));
  console.log("ACTIVE_ADMIN_READ_ONLY=PASS");
  console.log("ACTIVE_ADMIN_FORENSIC_SUMMARY=" + JSON.stringify({
    databaseName: DATABASE_NAME,
    databaseId: DATABASE_ID,
    activeAdmin: {
      status: admin.status,
      createdAt: Number(admin.created_at),
      bootstrap: bootstrap.map(row => ({
        status: row.status,
        issuedAt: Number(row.issued_at),
        expiresAt: Number(row.expires_at),
        consumedAt: row.consumed_at == null ? null : Number(row.consumed_at),
      })),
    },
    sessions: { total: sessionSummary.length, counts, records: sessionSummary },
    devices: { total: devices.length },
    securityEvents: eventSummary,
    sensitiveIdentifiersAndSecretsOmitted: true,
    readOnly: true,
  }));
  console.log("ACTIVE_ADMIN_READ_ONLY_RESULT=SUCCESS");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
