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
  "business_customer_store_accounts", "security_audit_head",
];

function safeDiagnosticText(value) {
  return String(value ?? "")
    .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/(authorization|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

export function formatCloudflareErrors(body) {
  const entries = [];
  for (const error of Array.isArray(body?.errors) ? body.errors : []) {
    entries.push({ source: "response", code: error?.code ?? null,
      message: safeDiagnosticText(error?.message ?? error?.error ?? "") });
  }
  for (const [index, result] of (Array.isArray(body?.result) ? body.result : []).entries()) {
    for (const error of Array.isArray(result?.errors) ? result.errors : []) {
      entries.push({ source: `result[${index}]`, code: error?.code ?? null,
        message: safeDiagnosticText(error?.message ?? error?.error ?? "") });
    }
    if (result?.error) {
      entries.push({ source: `result[${index}]`, code: result.error?.code ?? null,
        message: safeDiagnosticText(result.error?.message ?? result.error) });
    }
    if (result?.success === false && !result?.error && !(result?.errors?.length)) {
      entries.push({ source: `result[${index}]`, code: null,
        message: "Cloudflare returned success=false without an error message" });
    }
  }
  return entries.length ? JSON.stringify(entries) : "no Cloudflare error details returned";
}

async function api(path, token) {
  const response = await fetch(API + path, {
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const details = formatCloudflareErrors(body);
    throw new Error(`Cloudflare API error HTTP ${response.status} path=${path} details=${details}`);
  }
  return body;
}

export function assertReadOnlyStatement(sql) {
  const normalized = sql.trim().replace(/;\s*$/, "");
  assert.ok(!normalized.includes(";"), "Multiple SQL statements are forbidden");
  assert.doesNotMatch(normalized, /--|\/\*|\*\//);
  if (/^SELECT\b/i.test(normalized)) {
    assert.doesNotMatch(normalized, /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX)\b/i);
    return;
  }
  assert.fail("Only SELECT statements are permitted by the protected D1 audit");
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

async function query(sql) {
  assertReadOnlyStatement(sql);
  const response = await fetch(`${API}/accounts/${ACCOUNT_ID}/d1/database/${TARGET_DB_ID}/query`, {
    method: "POST",
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + D1_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ sql, params: [] }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true || !Array.isArray(body.result) ||
      body.result.length !== 1 || body.result[0].success !== true) {
    const details = formatCloudflareErrors(body);
    throw new Error(`D1 query failed HTTP ${response.status} statement=${safeDiagnosticText(sql)} details=${details}`);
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
  // Cloudflare D1's REST query authorizer rejects integrity_check and
  // foreign_key_check, including their table-valued PRAGMA forms. Do not call
  // either function: report full-database checks as unavailable instead.
  // Verify the migration-0008 FK contract from sqlite_master and test for
  // orphaned customer references with a plain, read-only SELECT.
  const customerAccountsTable = schema.find(row =>
    row.type === "table" && row.name === "business_customer_store_accounts");
  const customerAccountForeignKeyDeclared = Boolean(customerAccountsTable?.sql &&
    /FOREIGN KEY\\s*\\(\\s*customer_id\\s*\\)\\s*REFERENCES\\s+business_customers\\s*\\(\\s*customer_id\\s*\\)/i
      .test(customerAccountsTable.sql));
  const customerAccountOrphans = await query(`SELECT COUNT(*) AS count
    FROM business_customer_store_accounts a
    LEFT JOIN business_customers c ON c.customer_id = a.customer_id
    WHERE c.customer_id IS NULL`);
  const diff = migrationDiff(migrations);
  const tables = schema.filter(row => row.type === "table").map(row => String(row.name));
  const missingTables = EXPECTED_TABLES.filter(name => !tables.includes(name));
  const extraTables = tables.filter(name => !EXPECTED_TABLES.includes(name));
  const trigger = schema.find(row => row.type === "trigger" && row.name === "trg_sync_mutations_store_scope_immutable");
  const syncMutationsTable = schema.find(row => row.type === "table" && row.name === "sync_mutations");
  const scopeColumnOk = Boolean(syncMutationsTable?.sql && /\\bstore_scope_json\\b/i.test(syncMutationsTable.sql));
  const invalidMutationScopes = await query(`SELECT COUNT(*) AS count FROM sync_mutations m
    WHERE m.store_scope_json IS NOT NULL AND CASE
      WHEN json_valid(m.store_scope_json) = 0 THEN 1
      WHEN json_type(m.store_scope_json) <> 'array' THEN 1
      WHEN json_array_length(m.store_scope_json) NOT BETWEEN 1 AND 5 THEN 1
      WHEN EXISTS (SELECT 1 FROM json_each(m.store_scope_json) j
        WHERE j.type <> 'text' OR j.value NOT IN ('A1','A2','A3','A4','A5')) THEN 1
      WHEN (SELECT COUNT(*) FROM json_each(m.store_scope_json)) <>
           (SELECT COUNT(DISTINCT value) FROM json_each(m.store_scope_json)) THEN 1
      ELSE 0 END = 1`);
  const dataCounts = await query(`SELECT
    (SELECT COUNT(*) FROM business_customers) AS customers,
    (SELECT COUNT(*) FROM business_customer_ledger) AS customer_ledger_rows,
    (SELECT COUNT(*) FROM business_customer_store_accounts) AS store_accounts,
    (SELECT COUNT(*) FROM sync_mutations) AS mutation_rows,
    (SELECT COUNT(*) FROM sync_mutations WHERE store_scope_json IS NULL) AS null_historical_scopes,
    (SELECT COUNT(*) FROM auth_principals WHERE role = 'ADMIN' AND status = 'ACTIVE') AS active_admins`);
  const customerAccountOrphanCount = Number(customerAccountOrphans[0]?.count ?? -1);
  const customerAccountForeignKeyOk = customerAccountForeignKeyDeclared && customerAccountOrphanCount === 0;
  const scopeTriggerOk = Boolean(trigger?.sql &&
    /BEFORE UPDATE OF store_scope_json/i.test(trigger.sql) &&
    /SYNC_MUTATION_SCOPE_IMMUTABLE/.test(trigger.sql) &&
    /OLD\.store_scope_json IS NOT NEW\.store_scope_json/i.test(trigger.sql));
  const scopeColumnOk = mutationScopeColumn.length === 1;
  const invalidScopeCount = Number(invalidMutationScopes[0]?.count ?? -1);
  const checks = {
    customerStoreAccountForeignKey: customerAccountForeignKeyOk,
    migrationHistory: diff.orderedExactMatch,
    expectedTables: missingTables.length === 0 && extraTables.length === 0,
    immutableScopeTrigger: scopeTriggerOk,
    scopeColumn: scopeColumnOk,
    storedMutationScopesValid: invalidScopeCount === 0,
  };
  const summary = {
    audit: "COMPLETE", target: database, workerBinding, migrations, migrationDiff: diff,
    tableCount: tables.length, missingExpectedTables: missingTables, extraTables,
    schemaFingerprintSha256: schemaFingerprint(schema),
    customerAccountForeignKeyDeclared, customerAccountOrphanCount,
    verificationLimitations: [
      "Full SQLite integrity_check is unavailable: Cloudflare D1 REST query authorizer rejects it (SQLITE_AUTH).",
      "Full-database foreign_key_check is not run; only the migration-0008 customer-account FK is checked directly."
    ],
    triggerPresent: Boolean(trigger),
    immutableScopeTriggerVerified: scopeTriggerOk, storeScopeColumnPresent: scopeColumnOk,
    invalidStoredMutationScopeCount: invalidScopeCount, dataCounts: dataCounts[0] ?? {},
    checks,
    classification: Object.values(checks).every(Boolean)
      ? "STAGING_POST_MIGRATION_AUDIT_PASS_WITH_LIMITATIONS" : "STAGING_POST_MIGRATION_AUDIT_REVIEW_REQUIRED",
    safety: { mode: "READ_ONLY_SELECT_ONLY", businessRowContentsRead: false,
      rowsWritten: 0, migrationsApplied: false, workerDeployments: false,
      databasesCreatedOrDeleted: false },
  };
  console.log("STAGING_D1_SCHEMA_AUDIT_JSON=" + JSON.stringify(summary));
  if (!Object.values(checks).every(Boolean)) throw new Error("Post-migration audit checks require review");
  console.log("STAGING_D1_SCHEMA_AUDIT=PASS_WITH_LIMITATIONS");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
