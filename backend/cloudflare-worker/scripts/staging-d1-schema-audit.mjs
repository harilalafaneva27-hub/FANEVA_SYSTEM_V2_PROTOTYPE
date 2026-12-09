import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const D1_TOKEN = process.env.CLOUDFLARE_D1_READ_TOKEN;
const WORKER_TOKEN = process.env.CLOUDFLARE_WORKER_READ_TOKEN;
const EXPECTED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
export const TARGET_DB_ID = "db0a27e3-898c-4116-8730-7bd1da0a1a10";
export const TARGET_DB_NAME = "faneva-v2-staging-db";
export const EXPECTED_WORKER = "faneva-v2-staging-api";
export const EXPECTED_MIGRATIONS = [
  "0001_device_registry.sql",
  "0002_owner_bootstrap_sessions.sql",
  "0003_authoritative_business_ledger.sql",
  "0004_auth_credential_hardening.sql",
  "0005_store_attributed_customer_ledger.sql",
  "0006_security_audit_chain.sql",
  "0007_auth_password_hash_iterations.sql",
  "0008_customer_store_accounts.sql",
  "0009_sync_mutation_store_scope.sql",
];
export const EXPECTED_TABLES = [
  "owner_bootstrap", "auth_principals", "auth_sessions", "auth_store_grants",
  "device_registry", "request_nonces", "auth_login_throttles",
  "business_products", "business_customers", "business_stock", "business_sales",
  "business_sale_lines", "business_customer_ledger", "business_debt_payments",
  "business_transfers", "business_stock_movements", "sync_events",
  "sync_mutations", "sync_entity_versions", "security_audit_events",
  "business_customer_store_accounts",
];

async function api(path, token) {
  const response = await fetch(API + path, {
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const codes = (body.errors ?? []).map(e => e.code ?? "unknown").join(",");
    throw new Error(`Cloudflare API error HTTP ${response.status} path=${path} codes=${codes || "unknown"}`);
  }
  return body;
}

export function assertSelectOnly(sql) {
  const normalized = sql.trim().replace(/;\\s*$/, "");
  assert.match(normalized, /^SELECT\\b/i);
  assert.ok(!normalized.includes(";"));
  assert.ok(!/--|\\*/.test(normalized));
  assert.doesNotMatch(normalized, /\\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\\b/i);
}

export function migrationDiff(actual) {
  const set = new Set(actual);
  return {
    missing: EXPECTED_MIGRATIONS.filter(name => !set.has(name)),
    unexpected: actual.filter(name => !EXPECTED_MIGRATIONS.includes(name)),
    orderedExactMatch: actual.length === EXPECTED_MIGRATIONS.length &&
      actual.every((name, index) => name === EXPECTED_MIGRATIONS[index]),
  };
}

export function schemaFingerprint(objects) {
  const canonical = [...objects]
    .sort((a, b) => String(a.type).localeCompare(String(b.type)) || String(a.name).localeCompare(String(b.name)))
    .map(row => [row.type, row.name, row.sql ?? null]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

async function select(sql) {
  assertSelectOnly(sql);
  const body = await api(`/accounts/${ACCOUNT_ID}/d1/database/${TARGET_DB_ID}/query`, D1_TOKEN);
  // The query is sent separately below; this first response is intentionally unused.
  return body;
}

async function query(sql) {
  assertSelectOnly(sql);
  const response = await fetch(`${API}/accounts/${ACCOUNT_ID}/d1/database/${TARGET_DB_ID}/query`, {
    method: "POST",
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + D1_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ sql, params: [] }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true || !Array.isArray(body.result) ||
      body.result.length !== 1 || body.result[0].success !== true) {
    const codes = (body.errors ?? []).map(e => e.code ?? "unknown").join(",");
    throw new Error(`D1 query failed HTTP ${response.status} codes=${codes || "unknown"}`);
  }
  const result = body.result[0];
  assert.equal(Number(result.meta?.rows_written ?? 0), 0, "SELECT reported rows_written");
  assert.notEqual(result.meta?.changed_db, true, "SELECT reported changed_db=true");
  return result.results ?? [];
}

async function verifyTargetDatabase() {
  const body = await api(`/accounts/${ACCOUNT_ID}/d1/database?page=1&per_page=100`, D1_TOKEN);
  const db = (body.result ?? []).find(item => item.uuid === TARGET_DB_ID);
  assert.ok(db, "Protected staging D1 UUID was not found in this account");
  assert.equal(db.name, TARGET_DB_NAME, "Staging D1 name does not match expected target");
  return { name: db.name, id: db.uuid, createdAt: db.created_at ?? null };
}

async function verifyWorkerBinding() {
  const workers = await api(`/accounts/${ACCOUNT_ID}/workers/scripts`, WORKER_TOKEN);
  const worker = (workers.result ?? []).find(item => item.id === EXPECTED_WORKER);
  assert.ok(worker, "Expected staging Worker was not found");
  const settings = await api(`/accounts/${ACCOUNT_ID}/workers/scripts/${encodeURIComponent(EXPECTED_WORKER)}/settings`, WORKER_TOKEN);
  const bindings = settings.result?.bindings;
  assert.ok(Array.isArray(bindings), "Could not read staging Worker bindings");
  const matches = bindings.filter(binding => binding.type === "d1" && binding.name === "DB" && binding.id === TARGET_DB_ID);
  assert.equal(matches.length, 1, "Expected exactly one DB binding from staging Worker to protected staging D1");
  return { worker: EXPECTED_WORKER, binding: "DB", databaseId: TARGET_DB_ID };
}

async function main() {
  assert.equal(ACCOUNT_ID, EXPECTED_ACCOUNT_ID, "Unexpected Cloudflare account");
  assert.ok(D1_TOKEN, "D1 read-only token is required");
  assert.ok(WORKER_TOKEN, "Workers read-only token is required");
  const [database, workerBinding] = await Promise.all([verifyTargetDatabase(), verifyWorkerBinding()]);
  const migrations = (await query("SELECT name FROM d1_migrations ORDER BY name")).map(row => String(row.name));
  const schema = await query("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type,name");
  const diff = migrationDiff(migrations);
  const tables = schema.filter(row => row.type === "table").map(row => String(row.name));
  const missingTables = EXPECTED_TABLES.filter(name => !tables.includes(name));
  const extraTables = tables.filter(name => !EXPECTED_TABLES.includes(name));
  const summary = {
    audit: "COMPLETE",
    target: database,
    workerBinding,
    migrations,
    migrationDiff: diff,
    tableCount: tables.length,
    missingExpectedTables: missingTables,
    extraTables,
    schemaFingerprintSha256: schemaFingerprint(schema),
    classification: diff.orderedExactMatch && missingTables.length === 0 && extraTables.length === 0
      ? "STAGING_SCHEMA_MATCH" : "STAGING_SCHEMA_REVIEW_REQUIRED",
    safety: {
      mode: "SELECT_ONLY",
      businessRowContentsRead: false,
      rowsWritten: 0,
      migrationsApplied: false,
      workerDeployments: false,
      databasesCreatedOrDeleted: false,
    },
  };
  console.log("STAGING_D1_SCHEMA_AUDIT_JSON=" + JSON.stringify(summary));
  console.log("STAGING_D1_SCHEMA_AUDIT=PASS");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
