import assert from "node:assert/strict";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const D1_TOKEN = process.env.CLOUDFLARE_D1_READ_TOKEN;
const WORKER_TOKEN = process.env.CLOUDFLARE_WORKER_READ_TOKEN;
const EXPECTED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
export const TARGET_DB_ID = "db0a27e3-898c-4116-8730-7bd1da0a1a10";
export const TARGET_DB_NAME = "faneva-v2-staging-db";
export const EXPECTED_WORKER = "faneva-v2-staging-api";
export const EXPECTED_STORES = ["A1", "A2", "A3", "A4", "A5"];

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
  const response = await fetch(`${API}/accounts/${ACCOUNT_ID}/d1/database/${TARGET_DB_ID}/query`, {
    method: "POST",
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + D1_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const body = await response.json().catch(() => ({}));
  assert.ok(response.ok && body.success === true && Array.isArray(body.result) &&
    body.result.length === 1 && body.result[0].success === true, "D1 SELECT query failed");
  const result = body.result[0];
  assert.equal(Number(result.meta?.rows_written ?? 0), 0, "Read-only query reported writes");
  assert.notEqual(result.meta?.changed_db, true, "Read-only query reported database changes");
  return result.results ?? [];
}

export function classifySession(session, nowSeconds) {
  if (session.revoked_at != null) return "REVOKED";
  if (Number(session.expires_at) <= nowSeconds) return "EXPIRED";
  if (session.device_status !== "ACTIVE" || session.device_enrolled_at == null ||
      session.device_revoked_at != null) return "DEVICE_NOT_ACTIVE";
  if (Number(session.device_key_version) !== Number(session.key_version)) return "KEY_VERSION_MISMATCH";
  return "ACTIVE";
}

export function summarizeAuthState({ admins, grants, bootstrap, sessions, nowSeconds }) {
  const admin = admins.length === 1 ? admins[0] : null;
  const grantStores = grants.map(row => row.store_id).sort();
  const grantsMatch = JSON.stringify(grantStores) === JSON.stringify(EXPECTED_STORES);
  const sessionStates = sessions.map(row => classifySession(row, nowSeconds));
  const activeSessions = sessionStates.filter(state => state === "ACTIVE").length;
  return {
    activeAdminCount: admins.length,
    adminStatus: admin?.status ?? "NOT_UNIQUE",
    bootstrapStatus: bootstrap[0]?.status ?? "MISSING",
    bootstrapConsumed: bootstrap.length === 1 && bootstrap[0].status === "CONSUMED" &&
      bootstrap[0].consumed_at != null && bootstrap[0].consumed_by_admin === 1,
    grants: { stores: grantStores, exactA1ToA5: grantsMatch },
    sessions: {
      total: sessions.length,
      states: sessionStates,
      activeCount: activeSessions,
      deviceCount: new Set(sessions.map(row => row.device_id)).size,
    },
    checks: {
      exactlyOneActiveAdmin: admins.length === 1 && admin.status === "ACTIVE",
      bootstrapConsumed: bootstrap.length === 1 && bootstrap[0].status === "CONSUMED" &&
        bootstrap[0].consumed_at != null && bootstrap[0].consumed_by_admin === 1,
      grantsExactlyA1ToA5: grantsMatch,
      atLeastOneValidAdminSession: activeSessions >= 1,
    },
  };
}

async function main() {
  assert.equal(ACCOUNT_ID, EXPECTED_ACCOUNT_ID, "Unexpected Cloudflare account");
  assert.ok(D1_TOKEN && WORKER_TOKEN, "Read-only credentials are required");

  const databases = await api(`/accounts/${ACCOUNT_ID}/d1/database?page=1&per_page=100`, D1_TOKEN);
  const db = (databases.result ?? []).find(item => item.uuid === TARGET_DB_ID);
  assert.ok(db && db.name === TARGET_DB_NAME, "Protected staging D1 identity mismatch");

  const workers = await api(`/accounts/${ACCOUNT_ID}/workers/scripts`, WORKER_TOKEN);
  assert.ok((workers.result ?? []).some(item => item.id === EXPECTED_WORKER), "Expected Worker missing");
  const settings = await api(`/accounts/${ACCOUNT_ID}/workers/scripts/${encodeURIComponent(EXPECTED_WORKER)}/settings`, WORKER_TOKEN);
  const bindings = settings.result?.bindings ?? [];
  assert.equal(bindings.filter(item => item.type === "d1" && item.name === "DB" &&
    item.id === TARGET_DB_ID).length, 1, "Worker DB binding does not match protected staging D1");

  const admins = await select(
    "SELECT principal_id,status,created_by_bootstrap_id FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE'");
  assert.equal(admins.length, 1, "Expected exactly one ACTIVE ADMIN; stop for manual investigation");
  const admin = admins[0];
  assert.ok(admin.created_by_bootstrap_id, "ACTIVE ADMIN has no linked Owner Bootstrap record");

  const grants = await select(
    "SELECT store_id FROM auth_store_grants WHERE principal_id=? ORDER BY store_id", [admin.principal_id]);
  const bootstrap = await select(
    "SELECT status,consumed_at,CASE WHEN consumed_by_principal_id=? THEN 1 ELSE 0 END AS consumed_by_admin FROM owner_bootstrap WHERE bootstrap_id=?",
    [admin.principal_id, admin.created_by_bootstrap_id]);
  const sessions = await select(
    "SELECT s.expires_at,s.revoked_at,s.device_key_version,d.device_id,d.status AS device_status,d.key_version,d.enrolled_at AS device_enrolled_at,d.revoked_at AS device_revoked_at " +
    "FROM auth_sessions s JOIN device_registry d ON d.device_id=s.device_id " +
    "WHERE s.principal_id=? ORDER BY s.created_at", [admin.principal_id]);

  const summary = summarizeAuthState({
    admins, grants, bootstrap, sessions, nowSeconds: Math.floor(Date.now() / 1000),
  });
  const passed = Object.values(summary.checks).every(Boolean);
  const report = {
    target: { name: db.name, id: db.uuid },
    workerBinding: { worker: EXPECTED_WORKER, binding: "DB", databaseId: TARGET_DB_ID },
    ...summary,
    result: passed ? "AUTH_FOUNDATION_PASS" : "AUTH_FOUNDATION_REVIEW_REQUIRED",
    safety: {
      mode: "READ_ONLY_SELECT_ONLY",
      rowContentsRead: false,
      credentialHashesRead: false,
      rawTokensOrBootstrapCodesRead: false,
      personalIdentifiersOmitted: true,
      rowsWritten: 0,
      migrationsApplied: false,
      workerDeployments: false,
    },
  };
  console.log("STAGING_AUTH_FOUNDATION_AUDIT_JSON=" + JSON.stringify(report));
  console.log("STAGING_AUTH_FOUNDATION_AUDIT=" + report.result);
  if (!passed) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
