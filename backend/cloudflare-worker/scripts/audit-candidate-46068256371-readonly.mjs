import assert from "node:assert/strict";

const API = "https://api.cloudflare.com/client/v4";
const APPROVED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const APPROVED_DATABASE_NAME = "faneva-v2-disposable-46068256371-1";
const APPROVED_DATABASE_ID = "35bc65fb-2574-4d45-a9e2-0a197b8c9fd3";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;

assert.equal(ACCOUNT_ID, APPROVED_ACCOUNT_ID, "Cloudflare account is not the approved account");
assert.ok(TOKEN, "Cloudflare API token missing");

async function request(path, init = {}) {
  const response = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(20000),
    headers: {
      authorization: "Bearer " + TOKEN,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const errors = Array.isArray(body.errors) ? body.errors : [];
    const codes = errors.map(e => e.code ?? "unknown").join(",");
    const messages = errors.map(e => String(e.message ?? "unknown").replace(/[\\r\\n\\t]+/g, " ").slice(0, 300)).join(" | ");
    throw new Error("Cloudflare API failed: status=" + response.status +
      ", path=" + path + ", codes=" + (codes || "unknown") +
      ", messages=" + (messages || "none"));
  }
  return body.result;
}

function assertSelectOnly(sql) {
  const normalized = sql.trim().replace(/;\\s*$/, "");
  assert.match(normalized, /^SELECT\\b/i, "Read-only audit permits SELECT statements only");
  assert.ok(!normalized.includes(";"), "Multiple SQL statements are forbidden");
  assert.ok(!/--|\\/*/.test(normalized), "SQL comments are forbidden");
  assert.doesNotMatch(normalized,
    /\\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\\b/i,
    "Mutating or stateful SQL is forbidden");
}

async function select(sql) {
  assertSelectOnly(sql);
  const result = await request(
    "/accounts/" + ACCOUNT_ID + "/d1/database/" + APPROVED_DATABASE_ID + "/query",
    { method: "POST", body: JSON.stringify({ sql, params: [] }) },
  );
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true,
    "D1 SELECT did not return exactly one successful result");
  return result[0].results ?? [];
}

async function main() {
  const db = await request("/accounts/" + APPROVED_ACCOUNT_ID + "/d1/database/" + APPROVED_DATABASE_ID);
  assert.equal(db.uuid, APPROVED_DATABASE_ID, "D1 UUID mismatch");
  assert.equal(db.name, APPROVED_DATABASE_NAME, "D1 name mismatch");
  console.log("AUDIT_TARGET_IDENTITY=PASS");
  console.log("AUDIT_DATABASE_NAME=" + db.name);
  console.log("AUDIT_DATABASE_UUID=" + db.uuid);
  if (db.created_at) console.log("AUDIT_DATABASE_CREATED_AT=" + db.created_at);

  const schema = await select(
    "SELECT type,name,tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
  );
  const tables = schema.filter(row =>
    row?.type === "table" && typeof row.name === "string" &&
    !row.name.startsWith("sqlite_") && !row.name.startsWith("_cf_")
  ).map(row => row.name);
  assert.ok(tables.every(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)),
    "Unexpected SQLite table identifier");

  const counts = {};
  let totalRows = 0;
  for (const table of tables) {
    const rows = await select('SELECT COUNT(*) AS count FROM "' + table + '"');
    const count = Number(rows[0]?.count ?? NaN);
    assert.ok(Number.isSafeInteger(count) && count >= 0, "Invalid row count for " + table);
    counts[table] = count;
    totalRows += count;
  }
  const migrations = tables.includes("d1_migrations")
    ? await select("SELECT * FROM d1_migrations ORDER BY id")
    : [];

  console.log("AUDIT_SCHEMA_OBJECT_COUNT=" + schema.length);
  console.log("AUDIT_APPLICATION_TABLE_COUNT=" + tables.length);
  console.log("AUDIT_TABLE_ROW_COUNTS=" + JSON.stringify(counts));
  console.log("AUDIT_TOTAL_APPLICATION_ROWS=" + totalRows);
  console.log("AUDIT_MIGRATION_HISTORY=" + JSON.stringify(migrations));
  console.log("AUDIT_SQL_MODE=SELECT_ONLY");
  console.log("NO_D1_WRITES_OR_MIGRATIONS=YES");
  console.log("NO_WORKER_DEPLOYED=YES");
  console.log("AUDIT_COMPLETED=PASS");
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
