import assert from "node:assert/strict";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const D1_TOKEN = process.env.CLOUDFLARE_D1_READ_TOKEN;
const WORKER_TOKEN = process.env.CLOUDFLARE_WORKER_READ_TOKEN;
const EXPECTED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
export const TARGET_DB_ID = "db0a27e3-898c-4116-8730-7bd1da0a1a10";
export const TARGET_DB_NAME = "faneva-v2-staging-db";
export const EXPECTED_WORKER = "faneva-v2-staging-api";

export const TABLES = [
  "owner_bootstrap", "auth_principals", "auth_sessions", "auth_store_grants",
  "device_registry", "request_nonces", "auth_login_throttles",
  "business_products", "business_customers", "business_stock", "business_sales",
  "business_sale_lines", "business_customer_ledger", "business_debt_payments",
  "business_transfers", "business_stock_movements", "sync_events",
  "sync_mutations", "sync_entity_versions", "security_audit_events",
  "business_customer_store_accounts", "security_audit_head", "d1_migrations",
];
export const BUSINESS_TABLES = TABLES.filter(name => name.startsWith("business_"));
export const NON_BUSINESS_TABLES = TABLES.filter(name => !name.startsWith("business_"));

export function assertReadOnlyCountQuery(sql) {
  assert.match(sql, /^SELECT COUNT\(\*\) AS count FROM [a-z_][a-z0-9_]*$/);
  assert.ok(TABLES.includes(sql.split(" FROM ")[1]), "Count query must target an allowlisted table");
  assert.doesNotMatch(sql, /;|--|\/\*|\*\//);
}

async function api(path, token) {
  const response = await fetch(API + path, {
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  });
  const body = await response.json().catch(() => ({}));
  assert.ok(response.ok && body.success === true, `Cloudflare API failed for ${path}`);
  return body;
}

async function countTable(table) {
  const sql = `SELECT COUNT(*) AS count FROM ${table}`;
  assertReadOnlyCountQuery(sql);
  const response = await fetch(`${API}/accounts/${ACCOUNT_ID}/d1/database/${TARGET_DB_ID}/query`, {
    method: "POST",
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + D1_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ sql, params: [] }),
  });
  const body = await response.json().catch(() => ({}));
  assert.ok(response.ok && body.success === true && Array.isArray(body.result) &&
    body.result.length === 1 && body.result[0].success === true, `D1 count query failed for ${table}`);
  const result = body.result[0];
  assert.equal(Number(result.meta?.rows_written ?? 0), 0, `Unexpected write count for ${table}`);
  assert.notEqual(result.meta?.changed_db, true, `Database changed during count for ${table}`);
  const count = Number(result.results?.[0]?.count);
  assert.ok(Number.isSafeInteger(count) && count >= 0, `Invalid count for ${table}`);
  return count;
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
  assert.equal(bindings.filter(x => x.type === "d1" && x.name === "DB" && x.id === TARGET_DB_ID).length, 1,
    "Worker DB binding does not match protected staging D1");

  const counts = {};
  for (const table of TABLES) counts[table] = await countTable(table);
  const businessRows = Object.fromEntries(BUSINESS_TABLES.map(table => [table, counts[table]]));
  const nonBusinessRows = Object.fromEntries(NON_BUSINESS_TABLES.map(table => [table, counts[table]]));
  const businessTotal = Object.values(businessRows).reduce((a, b) => a + b, 0);
  const report = {
    audit: "COMPLETE",
    target: { name: db.name, id: db.uuid },
    workerBinding: { worker: EXPECTED_WORKER, binding: "DB", databaseId: TARGET_DB_ID },
    tableCountExpected: TABLES.length,
    tableCounts: counts,
    businessRows,
    nonBusinessRows,
    businessTotalRows: businessTotal,
    classification: businessTotal === 0 ? "NO_BUSINESS_ROWS_FOUND" : "BUSINESS_ROWS_PRESENT_REVIEW_REQUIRED",
    safety: {
      mode: "READ_ONLY_SELECT_COUNT_ONLY",
      rowContentsRead: false,
      tablesCounted: TABLES.length,
      rowsWritten: 0,
      migrationsApplied: false,
      workerDeployments: false,
      databasesCreatedOrDeleted: false,
    },
  };
  console.log("STAGING_D1_FULL_TABLE_INVENTORY_JSON=" + JSON.stringify(report));
  console.log("STAGING_D1_FULL_TABLE_INVENTORY=" + report.classification);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; });
}
