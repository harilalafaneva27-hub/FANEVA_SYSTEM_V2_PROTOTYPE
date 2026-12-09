import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const D1_TOKEN = process.env.CLOUDFLARE_D1_READ_TOKEN;
const WORKER_TOKEN = process.env.CLOUDFLARE_WORKER_READ_TOKEN;
const EXPECTED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const PROTECTED_IDS = new Set([
  "db0a27e3-898c-4116-8730-7bd1da0a1a10",
  "9123b4c4-49b5-411a-a583-a1b3d65aab0d",
]);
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

async function api(path, token, init = {}) {
  const response = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(20000),
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const codes = (body.errors ?? []).map(e => e.code ?? "unknown").join(",");
    throw new Error(`Cloudflare API error HTTP ${response.status} path=${path} codes=${codes || "unknown"}`);
  }
  return body;
}

function assertSelectOnly(sql) {
  const normalized = sql.trim().replace(/;\s*$/, "");
  assert.match(normalized, /^SELECT\b/i);
  assert.ok(!normalized.includes(";"));
  assert.ok(!/--|\/\*/.test(normalized));
  assert.doesNotMatch(normalized, /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\b/i);
}

async function select(databaseId, sql) {
  assertSelectOnly(sql);
  const body = await api(`/accounts/${ACCOUNT_ID}/d1/database/${databaseId}/query`, D1_TOKEN, {
    method: "POST",
    body: JSON.stringify({ sql, params: [] }),
  });
  assert.ok(Array.isArray(body.result) && body.result.length === 1 && body.result[0].success === true,
    "D1 SELECT did not return exactly one successful result");
  const result = body.result[0];
  const meta = result.meta ?? {};
  assert.equal(Number(meta.rows_written ?? 0), 0, "SELECT reported rows_written");
  assert.notEqual(meta.changed_db, true, "SELECT reported changed_db=true");
  return result.results ?? [];
}

async function listDatabases() {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const body = await api(`/accounts/${ACCOUNT_ID}/d1/database?page=${page}&per_page=100`, D1_TOKEN);
    assert.ok(Array.isArray(body.result), "D1 listing is not an array");
    all.push(...body.result);
    const info = body.result_info;
    if (!info || page >= Number(info.total_pages ?? 1)) return all;
  }
  throw new Error("D1 listing exceeded 20 pages; refusing partial audit");
}

async function listWorkerBindings() {
  const body = await api(`/accounts/${ACCOUNT_ID}/workers/scripts`, WORKER_TOKEN);
  assert.ok(Array.isArray(body.result) && body.result.length > 0,
    "Worker listing unavailable or empty; cannot establish binding inventory");
  const bindings = new Map();
  for (const worker of body.result) {
    const name = worker.id;
    assert.ok(typeof name === "string" && /^[A-Za-z0-9._-]+$/.test(name), "Unexpected Worker identifier");
    const settings = await api(`/accounts/${ACCOUNT_ID}/workers/scripts/${encodeURIComponent(name)}/settings`, WORKER_TOKEN);
    const list = settings.result?.bindings;
    assert.ok(Array.isArray(list), `Could not inspect bindings for Worker ${name}`);
    for (const binding of list) {
      if (binding.type === "d1" && typeof binding.id === "string") {
        const refs = bindings.get(binding.id) ?? [];
        refs.push(name);
        bindings.set(binding.id, refs);
      }
    }
  }
  return bindings;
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

async function inspectDatabase(db, workerBindings) {
  const workerRefs = workerBindings.get(db.uuid) ?? [];
  if (PROTECTED_IDS.has(db.uuid)) {
    return { name: db.name, id: db.uuid, classification: "KEEP_PROTECTED", workerRefs };
  }
  if (!db.name?.startsWith("faneva-v2-disposable-")) {
    return { name: db.name, id: db.uuid, classification: "OUT_OF_SCOPE", workerRefs };
  }

  let migrationRows;
  let schemaObjects;
  let readError = null;
  try {
    migrationRows = await select(db.uuid, "SELECT name FROM d1_migrations ORDER BY name");
    schemaObjects = await select(db.uuid,
      "SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type,name");
  } catch (error) {
    readError = error instanceof Error ? error.message : String(error);
  }

  if (readError) {
    return { name: db.name, id: db.uuid, createdAt: db.created_at ?? null,
      workerRefs, classification: "UNREADABLE", readError };
  }

  const migrations = migrationRows.map(row => String(row.name));
  const diff = migrationDiff(migrations);
  const tables = schemaObjects.filter(row => row.type === "table").map(row => row.name);
  const missingTables = EXPECTED_TABLES.filter(name => !tables.includes(name));
  const extraTables = tables.filter(name => !EXPECTED_TABLES.includes(name));
  const fingerprint = schemaFingerprint(schemaObjects);
  let classification = "SCHEMA_REVIEW";
  if (workerRefs.length > 0) classification = "KEEP_WORKER_BOUND";
  else if (diff.orderedExactMatch && missingTables.length === 0) classification = "MIGRATIONS_AND_TABLES_MATCH";
  else if (diff.missing.length > 0 || missingTables.length > 0 || extraTables.length > 0 || diff.unexpected.length > 0) classification = "MIGRATION_OR_SCHEMA_MISMATCH";

  return {
    name: db.name, id: db.uuid, createdAt: db.created_at ?? null,
    workerRefs, migrations, migrationDiff: diff,
    tableCount: tables.length, missingExpectedTables: missingTables,
    extraTables, schemaFingerprintSha256: fingerprint, classification,
  };
}

async function main() {
  assert.equal(ACCOUNT_ID, EXPECTED_ACCOUNT_ID, "Unexpected Cloudflare account");
  assert.ok(D1_TOKEN, "D1 read-only token is required");
  assert.ok(WORKER_TOKEN, "Workers read-only token is required");
  const [databases, workerBindings] = await Promise.all([listDatabases(), listWorkerBindings()]);
  const candidates = databases.filter(db =>
    db.name?.startsWith("faneva-v2-disposable-") || PROTECTED_IDS.has(db.uuid));
  assert.ok(candidates.length > 0, "No disposable D1 databases found");
  const results = [];
  for (const db of candidates) results.push(await inspectDatabase(db, workerBindings));
  const summary = {
    audit: "COMPLETE",
    accountId: EXPECTED_ACCOUNT_ID,
    totalAccountDatabases: databases.length,
    inspectedDisposableDatabases: results.length,
    classifications: Object.fromEntries([...new Set(results.map(x => x.classification))]
      .map(key => [key, results.filter(x => x.classification === key).length])),
    results,
    safety: {
      mode: "SELECT_ONLY",
      rowContentsNotRead: true,
      rowsWritten: 0,
      migrationsApplied: false,
      workerDeployments: false,
      databasesCreatedOrDeleted: false,
      externalConsumersCannotBeRuledOut: true,
    },
  };
  console.log("DISPOSABLE_D1_SCHEMA_AUDIT_JSON=" + JSON.stringify(summary));
  console.log("DISPOSABLE_D1_SCHEMA_AUDIT=PASS");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
