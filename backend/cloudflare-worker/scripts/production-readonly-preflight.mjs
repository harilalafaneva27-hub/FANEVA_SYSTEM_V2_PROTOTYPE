import assert from "node:assert/strict";

const API = "https://api.cloudflare.com/client/v4";
const EXPECTED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const EXPECTED_DB_NAME = "faneva-v2-production-db";
const EXPECTED_WORKER = "faneva-v2-production-api";
const EXPECTED_WORKER_ORIGIN = "https://faneva-v2-production-api.fanyaina29.workers.dev";
export const EXPECTED_MIGRATIONS = [
  "0001_device_registry", "0002_owner_bootstrap_sessions",
  "0003_authoritative_business_ledger", "0004_auth_credential_hardening",
  "0005_store_attributed_customer_ledger", "0006_security_audit_chain",
  "0007_auth_password_hash_iterations", "0008_customer_store_accounts",
  "0009_sync_mutation_store_scope", "0010_admin_device_recovery",
];

export function validateProductionIdentity({ accountId, databaseId }) {
  assert.equal(accountId, EXPECTED_ACCOUNT_ID, "Unexpected Cloudflare account");
  assert.match(databaseId ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "Production D1 UUID is missing or malformed");
  assert.notEqual(databaseId, "60017657-0fd2-43c7-89d4-cad3be6ebaec", "Disposable D1 UUID is forbidden");
  assert.notEqual(databaseId, "db0a27e3-898c-4116-8730-7bd1da0a1a10", "Main Staging D1 UUID is forbidden");
}

export function assertExactProductionMigrations(names) {
  assert.deepEqual(names.map(name => String(name).replace(/\.sql$/i, "")), EXPECTED_MIGRATIONS,
    "Production D1 must have exactly the reviewed contiguous migration baseline 0001-0010");
}

export function assertProductionWorkerBindings(bindings, databaseId) {
  const d1 = bindings.filter(binding =>
    binding.type === "d1" && binding.name === "DB" && binding.id === databaseId);
  assert.equal(d1.length, 1, "Production Worker DB binding must point to the exact Production D1");
  const environment = bindings.filter(binding =>
    binding.type === "plain_text" && binding.name === "FANEVA_ENVIRONMENT" && binding.text === "production");
  assert.equal(environment.length, 1, "Production Worker environment variable must equal production");
  const maintenance = bindings.filter(binding =>
    binding.type === "plain_text" && binding.name === "FANEVA_PRODUCTION_MAINTENANCE_MODE" && binding.text === "true");
  assert.equal(maintenance.length, 1, "Production Worker maintenance mode must remain enabled");
}

export function assertProductionRuntimeResponses(health, ready) {
  assert.equal(health?.ok, true, "Production /health must return ok=true");
  assert.equal(health?.service, "faneva-v2-production", "Production /health service identity mismatch");
  assert.equal(health?.environment, "production", "Production /health environment mismatch");
  assert.equal(health?.maintenanceMode, true, "Production /health must confirm maintenance mode");
  assert.equal(ready?.ok, true, "Production /ready must return ok=true");
  assert.equal(ready?.service, "faneva-v2-production", "Production /ready service identity mismatch");
  assert.equal(ready?.environment, "production", "Production /ready environment mismatch");
  assert.equal(ready?.database, "ready", "Production D1 readiness check failed");
  assert.equal(ready?.migrations, "verified", "Production migration readiness check failed");
  assert.equal(ready?.maintenanceMode, true, "Production /ready must confirm maintenance mode");
}

async function request(path, token) {
  const response = await fetch(API + path, {
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const codes = (body.errors ?? []).map(error => error.code ?? "unknown").join(",");
    throw new Error(`Cloudflare API failure HTTP ${response.status} path=${path} codes=${codes || "unknown"}`);
  }
  return body;
}

export function assertSelectOnly(sql) {
  const normalized = String(sql).trim().replace(/;\s*$/, "");
  assert.match(normalized, /^SELECT\b/i, "Only SELECT statements are permitted");
  assert.ok(!normalized.includes(";"), "Multiple SQL statements are forbidden");
  assert.doesNotMatch(normalized, /--|\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\b/i,
    "SQL mutation, DDL, comments and PRAGMA statements are forbidden");
}

async function select(sql, accountId, databaseId, token) {
  assertSelectOnly(sql);
  const response = await fetch(`${API}/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: "POST",
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ sql, params: [] }),
  });
  const body = await response.json().catch(() => ({}));
  assert.ok(response.ok && body.success === true && body.result?.length === 1 && body.result[0].success === true,
    "Production D1 read-only query failed");
  assert.equal(Number(body.result[0].meta?.rows_written ?? 0), 0, "Read-only query reported rows_written");
  assert.notEqual(body.result[0].meta?.changed_db, true, "Read-only query reported changed_db=true");
  return body.result[0].results ?? [];
}

export async function runProductionReadonlyPreflight(env = process.env) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const databaseId = env.FANEVA_V2_PRODUCTION_D1_ID;
  const d1Token = env.CLOUDFLARE_D1_READ_TOKEN;
  const workerToken = env.CLOUDFLARE_WORKER_READ_TOKEN;
  validateProductionIdentity({ accountId, databaseId });
  assert.ok(d1Token && workerToken, "Separate read-only D1 and Workers tokens are required");

  const db = await request(`/accounts/${accountId}/d1/database/${databaseId}`, d1Token);
  assert.equal(db.result?.uuid, databaseId, "Production D1 UUID mismatch");
  assert.equal(db.result?.name, EXPECTED_DB_NAME, "Production D1 name mismatch");

  const scripts = await request(`/accounts/${accountId}/workers/scripts`, workerToken);
  assert.ok((scripts.result ?? []).some(worker => worker.id === EXPECTED_WORKER),
    "Expected Production Worker does not exist");

  const settings = await request(`/accounts/${accountId}/workers/scripts/${encodeURIComponent(EXPECTED_WORKER)}/settings`, workerToken);
  assertProductionWorkerBindings(settings.result?.bindings ?? [], databaseId);

  const migrations = await select("SELECT name FROM d1_migrations ORDER BY name", accountId, databaseId, d1Token);
  assertExactProductionMigrations(migrations.map(row => row.name));

  const runtimeResponse = await fetch(EXPECTED_WORKER_ORIGIN + "/health", { signal: AbortSignal.timeout(20000) });
  assert.ok(runtimeResponse.ok, "Production Worker /health endpoint is not reachable");
  const health = await runtimeResponse.json();
  const readinessResponse = await fetch(EXPECTED_WORKER_ORIGIN + "/ready", { signal: AbortSignal.timeout(20000) });
  assert.ok(readinessResponse.ok, "Production Worker /ready endpoint is not ready");
  const ready = await readinessResponse.json();
  assertProductionRuntimeResponses(health, ready);

  const result = {
    status: "READ_ONLY_PREFLIGHT_PASS",
    accountId,
    databaseName: EXPECTED_DB_NAME,
    databaseId,
    workerName: EXPECTED_WORKER,
    workerOrigin: EXPECTED_WORKER_ORIGIN,
    runtime: { health: "PASS", readiness: "PASS", maintenanceMode: true },
    d1Binding: "DB",
    migrations: EXPECTED_MIGRATIONS,
    safety: { mode: "READ_ONLY", rowsWritten: 0, migrationsApplied: false, workerDeployed: false, resourcesCreated: false },
  };
  console.log("PRODUCTION_READONLY_PREFLIGHT=" + JSON.stringify(result));
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runProductionReadonlyPreflight().catch(error => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
