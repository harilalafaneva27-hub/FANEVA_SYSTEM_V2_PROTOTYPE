import assert from "node:assert/strict";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const D1_TOKEN = process.env.CLOUDFLARE_D1_READ_TOKEN;
const WORKER_TOKEN = process.env.CLOUDFLARE_WORKER_READ_TOKEN;
const EXPECTED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const DB_ID = "db0a27e3-898c-4116-8730-7bd1da0a1a10";
const DB_NAME = "faneva-v2-staging-db";
const WORKER = "faneva-v2-staging-api";
const EXPECTED_BASELINE_MIGRATIONS = ["0001_device_registry.sql","0002_owner_bootstrap_sessions.sql","0003_authoritative_business_ledger.sql","0004_auth_credential_hardening.sql","0005_store_attributed_customer_ledger.sql","0006_security_audit_chain.sql","0007_auth_password_hash_iterations.sql","0008_customer_store_accounts.sql","0009_sync_mutation_store_scope.sql"];

export function hasExpectedBaseline(migrations) {
  return JSON.stringify(migrations) === JSON.stringify(EXPECTED_BASELINE_MIGRATIONS);
}

export function assertSelectOnly(sql) {
  const normalized = sql.trim().replace(/;\s*$/, "");
  assert.match(normalized, /^SELECT\b/i);
  assert.ok(!normalized.includes(";"));
  assert.ok(!/--|\*/.test(normalized));
  assert.doesNotMatch(normalized, /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\b/i);
}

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

async function query(sql) {
  assertSelectOnly(sql);
  const response = await fetch(`${API}/accounts/${ACCOUNT_ID}/d1/database/${DB_ID}/query`, {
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

async function verifyTarget() {
  const [dbs, workers] = await Promise.all([
    api(`/accounts/${ACCOUNT_ID}/d1/database?page=1&per_page=100`, D1_TOKEN),
    api(`/accounts/${ACCOUNT_ID}/workers/scripts`, WORKER_TOKEN),
  ]);
  const db = (dbs.result ?? []).find(x => x.uuid === DB_ID);
  assert.ok(db, "Protected staging D1 UUID not found");
  assert.equal(db.name, DB_NAME);
  const worker = (workers.result ?? []).find(x => x.id === WORKER);
  assert.ok(worker, "Expected staging Worker not found");
  const settings = await api(`/accounts/${ACCOUNT_ID}/workers/scripts/${encodeURIComponent(WORKER)}/settings`, WORKER_TOKEN);
  const matches = (settings.result?.bindings ?? []).filter(x => x.type === "d1" && x.name === "DB" && x.id === DB_ID);
  assert.equal(matches.length, 1, "Worker DB binding does not point exactly to protected staging D1");
  return { database: DB_NAME, databaseId: DB_ID, worker, binding: "DB" };
}

async function main() {
  assert.equal(ACCOUNT_ID, EXPECTED_ACCOUNT_ID, "Unexpected Cloudflare account");
  assert.ok(D1_TOKEN && WORKER_TOKEN, "Read-only D1 and Worker tokens are required");
  const target = await verifyTarget();

  const [migrations, objects, customerColumns, ledgerColumns, mutationColumns, adminStats] = await Promise.all([
    query("SELECT name FROM d1_migrations ORDER BY name"),
    query("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type,name"),
    query("SELECT name FROM pragma_table_info('business_customers') ORDER BY name"),
    query("SELECT name FROM pragma_table_info('business_customer_ledger') ORDER BY name"),
    query("SELECT name FROM pragma_table_info('sync_mutations') ORDER BY name"),
    query("SELECT COUNT(1) AS active_admins FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE'"),
  ]);

  const tables = new Set(objects.filter(x => x.type === "table").map(x => String(x.name)));
  const views = new Set(objects.filter(x => x.type === "view").map(x => String(x.name)));
  const triggers = new Set(objects.filter(x => x.type === "trigger").map(x => String(x.name)));
  const customer = new Set(customerColumns.map(x => String(x.name)));
  const ledger = new Set(ledgerColumns.map(x => String(x.name)));
  const mutation = new Set(mutationColumns.map(x => String(x.name)));
  for (const name of ["business_customers", "business_customer_ledger", "sync_mutations"]) {
    assert.ok(tables.has(name), `Required table missing: ${name}`);
  }
  for (const name of ["customer_id", "credit_limit_mga"]) assert.ok(customer.has(name), `Missing business_customers.${name}`);
  for (const name of ["customer_id", "store_id", "delta_mga"]) assert.ok(ledger.has(name), `Missing business_customer_ledger.${name}`);
  for (const name of ["mutation_id", "entity_type", "status", "created_at"]) assert.ok(mutation.has(name), `Missing sync_mutations.${name}`);

  const customerStats = (await query(
    "SELECT COUNT(1) AS customer_count, SUM(CASE WHEN credit_limit_mga > 0 THEN 1 ELSE 0 END) AS customers_with_global_credit_limit, COALESCE(SUM(credit_limit_mga),0) AS global_credit_limit_total_mga FROM business_customers"
  ))[0];
  const ledgerStats = (await query(
    "SELECT COUNT(1) AS ledger_rows, SUM(CASE WHEN store_id IS NULL THEN 1 ELSE 0 END) AS historical_unattributed_rows, SUM(CASE WHEN store_id IS NOT NULL THEN 1 ELSE 0 END) AS store_attributed_rows, SUM(CASE WHEN store_id IS NOT NULL AND store_id NOT IN ('A1','A2','A3','A4','A5') THEN 1 ELSE 0 END) AS invalid_store_rows FROM business_customer_ledger"
  ))[0];
  const ledgerByStore = await query(
    "SELECT store_id, COUNT(1) AS row_count, COUNT(DISTINCT customer_id) AS customer_count FROM business_customer_ledger WHERE store_id IS NOT NULL GROUP BY store_id ORDER BY store_id"
  );
  const mutationStats = (await query(
    "SELECT COUNT(1) AS mutation_rows, SUM(CASE WHEN status = 'APPLIED' THEN 1 ELSE 0 END) AS applied_rows, SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected_rows, SUM(CASE WHEN status = 'CONFLICT' THEN 1 ELSE 0 END) AS conflict_rows FROM sync_mutations"
  ))[0];
  const mutationByEntity = await query(
    "SELECT entity_type, status, COUNT(1) AS row_count FROM sync_mutations GROUP BY entity_type, status ORDER BY entity_type, status"
  );

  const hasAccountsTable = tables.has("business_customer_store_accounts");
  const hasAccountsView = views.has("business_customer_store_balances");
  const hasScopeColumn = mutation.has("store_scope_json");
  const hasScopeTrigger = triggers.has("trg_sync_mutations_store_scope_immutable");
  const hasMigration8 = migrations.some(x => x.name === "0008_customer_store_accounts.sql");
  const hasMigration9 = migrations.some(x => x.name === "0009_sync_mutation_store_scope.sql");
  const hasRecoveryTable = tables.has("admin_device_recovery_challenges");
  const indexNames = new Set(objects.filter(x => x.type === "index").map(x => String(x.name)));
  const hasRecoverySingleIssuedIndex = indexNames.has("idx_admin_device_recovery_single_issued");
  const hasRecoveryTargetIndex = indexNames.has("idx_admin_device_recovery_target");
  const actualMigrations = migrations.map(x => String(x.name));
  const activeAdminCount = Number(adminStats[0]?.active_admins ?? -1);

  const blockers = [];
  if (!hasExpectedBaseline(actualMigrations)) blockers.push("migration history must be exact contiguous 0001-0009 before migration 0010");
  if (!hasAccountsTable || !hasAccountsView || !hasMigration8) blockers.push("migration 0008 schema/history is incomplete or inconsistent");
  if (!hasScopeColumn || !hasScopeTrigger || !hasMigration9) blockers.push("migration 0009 schema/history is incomplete or inconsistent");
  if (hasRecoveryTable || hasRecoverySingleIssuedIndex || hasRecoveryTargetIndex) blockers.push("migration 0010 objects already exist; inspect state and do not replay blindly");
  if (activeAdminCount !== 1) blockers.push("expected exactly one existing ACTIVE ADMIN; preserve it and investigate before migration");
  if (Number(ledgerStats.invalid_store_rows ?? 0) > 0) blockers.push("ledger contains invalid store attribution");
  if (Number(customerStats.customers_with_global_credit_limit ?? 0) > 0) blockers.push("legacy global customer credit limits exist and must not be auto-copied to stores");

  const summary = {
    audit: "COMPLETE",
    target,
    currentMigrations: migrations.map(x => String(x.name)),
    migration0008: {
      accountsTableExists: hasAccountsTable,
      balancesViewExists: hasAccountsView,
      customerStats,
      ledgerStats,
      ledgerByStore,
      historicalNullStoreRowsAreNotBackfilled: true,
      automaticCreditLimitCopyProhibited: true,
    },
    activeAdminCount,
    migration0010: {
      recoveryTableExists: hasRecoveryTable,
      singleIssuedIndexExists: hasRecoverySingleIssuedIndex,
      targetIndexExists: hasRecoveryTargetIndex,
      migrationPending: !actualMigrations.includes("0010_admin_device_recovery.sql"),
      existingActiveAdminMustRemainUnchanged: true,
    },
    migration0009: {
      storeScopeColumnExists: hasScopeColumn,
      immutableTriggerExists: hasScopeTrigger,
      mutationStats,
      mutationByEntity,
      existingMutationRowsWillRemainUnscopedAfterAddColumn: true,
      historicalReadbackMustFailClosed: true,
    },
    blockers,
    classification: blockers.length === 0 ? "PREFLIGHT_READY_FOR_BACKUP_AND_MIGRATION_REVIEW" : "PREFLIGHT_BLOCKED",
    safety: {
      mode: "SELECT_ONLY",
      businessRowContentsRead: false,
      onlyAggregateCountsAndSchemaMetadataRead: true,
      rowsWritten: 0,
      migrationsApplied: false,
      workerDeployments: false,
      databasesCreatedOrDeleted: false,
    },
  };
  console.log("STAGING_D1_MIGRATION_PREFLIGHT_JSON=" + JSON.stringify(summary));
  if (blockers.length === 0) {
    console.log("STAGING_D1_MIGRATION_PREFLIGHT=PASS");
  } else {
    console.error("STAGING_D1_MIGRATION_PREFLIGHT=BLOCKED");
    process.exitCode = 20;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
