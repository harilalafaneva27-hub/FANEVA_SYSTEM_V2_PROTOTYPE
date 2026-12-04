import assert from "node:assert/strict";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const DATABASE_NAME = "faneva-v2-disposable-46154399479-1";
const DATABASE_ID = "6ea4e62c-d611-4217-a198-bb88d276b1e9";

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
  if (!response.ok || body.success !== true) {
    const messages = Array.isArray(body.errors)
      ? body.errors.map(item => item.message ?? item.code).join("; ")
      : "";
    throw new Error(`Cloudflare API failed (HTTP ${response.status})${messages ? ": " + messages : ""}`);
  }
  return body.result;
}

async function query(sql) {
  const normalized = String(sql).trim();
  assert.match(normalized, /^SELECT\b/i, "Forensic audit permits SELECT statements only");
  assert.ok(!normalized.includes(";"), "Forensic audit rejected multiple SQL statements");
  const result = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`, {
    method: "POST",
    body: JSON.stringify({ sql: normalized, params: [] }),
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true,
    "D1 did not return exactly one successful query result");
  return result[0].results ?? [];
}

async function main() {
  assert.equal(required("INPUT_DATABASE_NAME"), DATABASE_NAME);
  assert.equal(required("INPUT_DATABASE_ID"), DATABASE_ID);
  assert.equal(required("INPUT_CONFIRM_DATABASE_NAME"), DATABASE_NAME);
  assert.equal(required("INPUT_CONFIRM_DATABASE_ID"), DATABASE_ID);
  assert.equal(required("INPUT_ENVIRONMENT"), "staging");

  const identity = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}`);
  assert.equal(identity.uuid, DATABASE_ID, "Cloudflare D1 UUID mismatch");
  assert.equal(identity.name, DATABASE_NAME, "Cloudflare D1 name mismatch");
  console.log("AUTH_FORENSIC_TARGET_IDENTITY=PASS");

  // Never select password hashes/salts, session token hashes, device public keys,
  // bootstrap code digests, nonce values, or principal/device identifiers.
  const principals = await query(
    "SELECT role,status,failed_login_attempts,locked_until FROM auth_principals ORDER BY role,status");
  const sessions = await query(
    "SELECT p.role,p.status AS principal_status,s.expires_at,s.revoked_at,s.last_seen_at,s.device_key_version AS session_key_version,d.status AS device_status,d.key_version AS current_device_key_version FROM auth_sessions s JOIN auth_principals p ON p.principal_id=s.principal_id JOIN device_registry d ON d.device_id=s.device_id ORDER BY s.created_at");
  const devices = await query(
    "SELECT status,key_algorithm,key_version,enrolled_at,revoked_at FROM device_registry ORDER BY status,key_version");
  const grants = await query(
    "SELECT store_id,COUNT(*) AS grant_count FROM auth_store_grants GROUP BY store_id ORDER BY store_id");
  const bootstrap = await query(
    "SELECT status,failed_attempts,expires_at,consumed_at,CASE WHEN consumed_by_principal_id IS NOT NULL AND EXISTS (SELECT 1 FROM auth_principals p WHERE p.principal_id=owner_bootstrap.consumed_by_principal_id AND p.role='ADMIN' AND p.status='ACTIVE') THEN 1 ELSE 0 END AS consumed_by_active_admin FROM owner_bootstrap ORDER BY issued_at");

  const now = Math.floor(Date.now() / 1000);
  const principalSummary = principals.map(row => ({
    role: row.role,
    status: row.status,
    failedLoginAttempts: Number(row.failed_login_attempts),
    currentlyLocked: row.locked_until !== null && Number(row.locked_until) > now,
  }));
  const sessionSummary = {
    total: sessions.length,
    active: sessions.filter(row =>
      row.revoked_at === null &&
      Number(row.expires_at) > now &&
      row.principal_status === "ACTIVE" &&
      row.device_status === "ACTIVE" &&
      Number(row.session_key_version) === Number(row.current_device_key_version)).length,
    revoked: sessions.filter(row => row.revoked_at !== null).length,
    expired: sessions.filter(row => Number(row.expires_at) <= now).length,
    attachedToInactivePrincipal: sessions.filter(row => row.principal_status !== "ACTIVE").length,
    attachedToInactiveDevice: sessions.filter(row => row.device_status !== "ACTIVE").length,
    deviceKeyVersionMismatch: sessions.filter(row =>
      Number(row.session_key_version) !== Number(row.current_device_key_version)).length,
    roles: [...new Set(sessions.map(row => row.role))].sort(),
  };
  const deviceSummary = devices.map(row => ({
    status: row.status,
    keyAlgorithm: row.key_algorithm,
    keyVersion: Number(row.key_version),
    enrolled: row.enrolled_at !== null,
    revoked: row.revoked_at !== null,
  }));
  const grantSummary = grants.map(row => ({
    storeId: row.store_id,
    grantCount: Number(row.grant_count),
  }));
  const bootstrapSummary = bootstrap.map(row => ({
    status: row.status,
    failedAttempts: Number(row.failed_attempts),
    expired: Number(row.expires_at) < now,
    consumed: row.consumed_at !== null,
    consumedByActiveAdmin: Number(row.consumed_by_active_admin) === 1,
  }));

  assert.ok(principals.length <= 1, "Unexpected multiple auth principals in approved disposable D1");
  assert.ok(sessions.length <= 20, "Unexpected session volume; stop and inspect manually");
  assert.ok(devices.length <= 10, "Unexpected device volume; stop and inspect manually");

  console.log("AUTH_FORENSIC_READ_ONLY=PASS");
  console.log("AUTH_FORENSIC_SUMMARY=" + JSON.stringify({
    databaseName: DATABASE_NAME,
    databaseId: DATABASE_ID,
    principals: principalSummary,
    sessions: sessionSummary,
    devices: deviceSummary,
    storeGrants: grantSummary,
    ownerBootstrap: bootstrapSummary,
    secretsExcluded: true,
    readOnly: true,
  }));
  console.log("AUTH_FORENSIC_RESULT=SUCCESS");
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
