import assert from "node:assert/strict";
import { writeFileSync, appendFileSync } from "node:fs";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const candidates = [
  ["faneva-v2-disposable-20261128-test02", "81760fc4-8540-4bb9-baf6-81c2a7f4237c"],
  ["faneva-v2-disposable-46070296564-1", "0bdd3a3c-aa2b-4bf5-ad54-6f9cb92de467"],
  ["faneva-v2-disposable-46055147554-1", "398245e4-b98b-4348-a5d4-57b67cefda83"],
];
assert.equal(process.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT_ID, "Cloudflare account mismatch");
assert.ok(TOKEN, "D1 Read token missing");

async function request(path, init = {}) {
  const response = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(20000),
    headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const codes = (body.errors ?? []).map(e => e.code ?? "unknown").join(",");
    throw new Error("Cloudflare API failed: HTTP " + response.status + "; codes=" + (codes || "unknown"));
  }
  return body.result;
}

function assertSelectOnly(sql) {
  const normalized = sql.trim().replace(/;\\s*$/, "");
  assert.match(normalized, /^SELECT\\b/i);
  assert.ok(!normalized.includes(";"), "Multiple SQL statements forbidden");
  assert.doesNotMatch(normalized, /\\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\\b/i);
}
async function select(id, sql) {
  assertSelectOnly(sql);
  const result = await request("/accounts/" + ACCOUNT_ID + "/d1/database/" + id + "/query", {
    method: "POST", body: JSON.stringify({ sql, params: [] }),
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true, "D1 SELECT failed");
  const meta = result[0].meta ?? {};
  assert.equal(Number(meta.rows_written ?? 0), 0, "Read-only invariant: rows_written");
  assert.equal(Number(meta.changes ?? 0), 0, "Read-only invariant: changes");
  return result[0].results ?? [];
}

async function main() {
  const report = {
    audit: "Three zero-repository-reference disposable D1 deep read-only audit",
    generatedAt: new Date().toISOString(),
    accountId: ACCOUNT_ID,
    sqlMode: "SELECT_ONLY",
    writes: 0,
    migrationsApplied: 0,
    workersDeployed: 0,
    candidates: [],
  };

  for (const [name, id] of candidates) {
    const meta = await request("/accounts/" + ACCOUNT_ID + "/d1/database/" + id);
    assert.equal(meta.uuid, id, "D1 UUID mismatch for " + name);
    assert.equal(meta.name, name, "D1 name mismatch for " + id);

    const schema = await select(id,
      "SELECT type,name,tbl_name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
    const tables = schema.filter(x => x.type === "table" && typeof x.name === "string" &&
      !x.name.startsWith("_cf_") && /^[A-Za-z_][A-Za-z0-9_]*$/.test(x.name)).map(x => x.name);

    const rowCounts = {};
    let totalRows = 0;
    for (const table of tables) {
      const rows = await select(id, 'SELECT COUNT(*) AS row_count FROM "' + table + '"');
      const n = Number(rows[0]?.row_count);
      assert.ok(Number.isSafeInteger(n) && n >= 0, "Invalid count for " + table);
      rowCounts[table] = n;
      totalRows += n;
    }

    const has = table => tables.includes(table);
    const grouped = async (sql) => select(id, sql);
    const aggregates = {};
    if (has("auth_principals")) aggregates.principalsByStatusAndRole =
      await grouped("SELECT status,role,COUNT(*) AS count FROM auth_principals GROUP BY status,role ORDER BY status,role");
    if (has("auth_sessions")) aggregates.sessions =
      await grouped("SELECT COUNT(*) AS total, SUM(CASE WHEN revoked_at IS NULL THEN 1 ELSE 0 END) AS not_revoked, SUM(CASE WHEN revoked_at IS NULL AND expires_at > CAST(strftime('%s','now') AS INTEGER) THEN 1 ELSE 0 END) AS currently_unexpired, MIN(created_at) AS first_created_at, MAX(created_at) AS last_created_at FROM auth_sessions");
    if (has("device_registry")) aggregates.devicesByStatusAndDates =
      await grouped("SELECT status,COUNT(*) AS count,MIN(created_at) AS first_created_at,MAX(created_at) AS last_created_at FROM device_registry GROUP BY status ORDER BY status");
    if (has("owner_bootstrap")) aggregates.bootstrapByStatusAndDates =
      await grouped("SELECT status,COUNT(*) AS count,MIN(issued_at) AS first_issued_at,MAX(issued_at) AS last_issued_at,MAX(consumed_at) AS last_consumed_at FROM owner_bootstrap GROUP BY status ORDER BY status");
    if (has("security_audit_events")) aggregates.securityEventsByTypeAndOutcome =
      await grouped("SELECT event_type,outcome,COUNT(*) AS count,MIN(occurred_at) AS first_occurred_at,MAX(occurred_at) AS last_occurred_at FROM security_audit_events GROUP BY event_type,outcome ORDER BY event_type,outcome");
    if (has("d1_migrations")) aggregates.migrationHistory =
      await grouped("SELECT name,applied_at FROM d1_migrations ORDER BY id");

    const businessRows = Object.entries(rowCounts)
      .filter(([table]) => table.startsWith("business_"))
      .reduce((sum, [, count]) => sum + count, 0);
    report.candidates.push({
      name, uuid: id, createdAt: meta.created_at ?? null, fileSizeBytes: meta.file_size ?? meta.size ?? null,
      applicationTableCount: tables.length, rowCounts, totalApplicationRows: totalRows,
      businessTableRows: businessRows, aggregates,
      assessment: totalRows === 20 && businessRows === 0
        ? "EMPTY_OF_BUSINESS_DATA_BUT_CONTAINS_AUTH_AND_SECURITY_RECORDS"
        : "RETAIN_OR_INVESTIGATE",
    });
  }

  writeFileSync("candidate-d1-deep-audit.json", JSON.stringify(report, null, 2) + "\\n");
  const lines = [
    "# FANEVA V2 — three candidate D1 deep read-only audit",
    "",
    "- D1 credentials: **D1 Read only**",
    "- SQL: **SELECT only**",
    "- D1 writes / migrations / Worker deployments: **0**",
    "",
    "| Database | Application rows | Business rows | Assessment |",
    "|---|---:|---:|---|",
    ...report.candidates.map(x => "| " + x.name + " | " + x.totalApplicationRows + " | " + x.businessTableRows + " | " + x.assessment + " |"),
    "",
    "This audit reports counts, status groupings, timestamps and migration names only. It does not select usernames, password hashes, session tokens, device keys, customer data or business row contents.",
    "It does not query historical traffic or external integrations. No deletion decision is made.",
  ];
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\\n"));
  console.log("CANDIDATE_D1_DEEP_AUDIT=PASS");
  console.log("CANDIDATES_AUDITED=" + report.candidates.length);
  console.log("D1_WRITES=0");
  console.log("MIGRATIONS_APPLIED=0");
  console.log("WORKERS_DEPLOYED=0");
}
main().catch(error => { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; });
