import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const DATABASE_NAME = "faneva-v2-disposable-46154399479-1";
const DATABASE_ID = "6ea4e62c-d611-4217-a198-bb88d276b1e9";
const HISTORICAL_RUNS = [
  { id: 47277605631, evidence: "expired bootstrap rows locked; device enrollment, ADMIN bootstrap/login, session, master-data fixtures and security audit writes confirmed; SALE rejected before downstream transfer/debt steps" },
  { id: 47158884197, evidence: "three expired bootstrap rows locked; preview failed before fixture setup" },
  { id: 47146993102, evidence: "two expired bootstrap rows locked; preview failed before fixture setup" },
  { id: 47115271608, evidence: "migration 0008 applied and one expired bootstrap row locked; preview failed before fixture setup" },
  { id: 47109370086, evidence: "preflight rejected multiple bootstrap rows; no write observed in available logs" },
  { id: 46156928355, evidence: "schema/pre-fixture reads completed; preview failed before fixture setup; no write observed in available logs" }
];

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Required protected value missing: ${name}`);
  return value;
}
async function api(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    signal: AbortSignal.timeout(20000),
    headers: {
      authorization: `Bearer ${required("CLOUDFLARE_D1_READ_TOKEN")}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const messages = Array.isArray(body.errors) ? body.errors.map(x => x.message ?? x.code).join("; ") : "";
    throw new Error(`Cloudflare API failed (HTTP ${response.status})${messages ? ": " + messages : ""}`);
  }
  return body.result;
}
async function read(sql) {
  const normalized = String(sql).trim();
  assert.ok(/^(?:SELECT\\b|PRAGMA\\s+foreign_key_check\\b)/i.test(normalized),
    "Read-only gate permits SELECT and PRAGMA foreign_key_check only");
  assert.ok(!normalized.includes(";"), "Multiple SQL statements are forbidden");
  const result = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`, {
    method: "POST",
    body: JSON.stringify({ sql: normalized, params: [] }),
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true,
    "D1 did not return exactly one successful read result");
  const meta = result[0].meta ?? {};
  assert.equal(Number(meta.rows_written ?? 0), 0, "Read-only query reported rows_written");
  assert.equal(Number(meta.changes ?? 0), 0, "Read-only query reported changes");
  assert.notEqual(meta.changed_db, true, "Read-only query reported changed_db=true");
  return { rows: result[0].results ?? [], meta };
}
function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
function verifySecurityAuditChain(events, heads) {
  assert.ok(Array.isArray(heads) && heads.length === 1, "Expected exactly one security audit head");
  let previousHash = "0".repeat(64);
  for (let i = 0; i < events.length; i++) {
    const row = events[i];
    assert.equal(Number(row.sequence), i + 1, "Security audit sequence is not contiguous");
    assert.equal(row.previous_hash, previousHash, "Security audit previous hash mismatch");
    const metadata = JSON.parse(row.metadata_json);
    const canonicalMetadata = JSON.stringify(Object.fromEntries(
      Object.entries(metadata).sort(([a], [b]) => a.localeCompare(b))));
    assert.equal(row.metadata_json, canonicalMetadata, "Security audit metadata is not canonical JSON");
    const canonical = JSON.stringify([
      "FANEVA-SECURITY-AUDIT", 1, row.event_id, row.event_type, Number(row.occurred_at),
      row.actor_principal_id ?? null, row.actor_device_id ?? null,
      row.target_device_id ?? null, row.request_id ?? null, row.outcome,
      row.metadata_json, previousHash,
    ]);
    const expectedHash = sha256(Buffer.from(canonical, "utf8"));
    assert.equal(row.event_hash, expectedHash, "Security audit event SHA-256 mismatch");
    previousHash = expectedHash;
  }
  assert.equal(heads[0].last_event_hash, previousHash, "Security audit head hash mismatch");
  assert.equal(Number(heads[0].last_sequence), events.length, "Security audit head sequence mismatch");
  return { eventCount: events.length, lastSequence: events.length, lastEventHash: previousHash };
}
async function main() {
  assert.equal(required("INPUT_ENVIRONMENT"), "staging");
  for (const [env, expected] of [
    ["INPUT_DATABASE_NAME", DATABASE_NAME], ["INPUT_CONFIRM_DATABASE_NAME", DATABASE_NAME],
    ["INPUT_DATABASE_ID", DATABASE_ID], ["INPUT_CONFIRM_DATABASE_ID", DATABASE_ID],
  ]) assert.equal(required(env), expected, `${env} does not match pinned disposable target`);

  const identity = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}`);
  assert.equal(identity.uuid, DATABASE_ID);
  assert.equal(identity.name, DATABASE_NAME);
  console.log("TARGET_D1_IDENTITY=PASS");

  const schemaResult = await read(
    "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
  const tables = schemaResult.rows.filter(x => x.type === "table" &&
    typeof x.name === "string" && !x.name.startsWith("_cf_"));
  const tableCounts = {};
  for (const table of tables) {
    assert.match(table.name, /^[A-Za-z_][A-Za-z0-9_]*$/, "Unsafe table identifier from sqlite_schema");
    const count = await read(`SELECT COUNT(*) AS count FROM "${table.name}"`);
    const n = Number(count.rows[0]?.count);
    assert.ok(Number.isSafeInteger(n) && n >= 0, `Invalid row count for ${table.name}`);
    tableCounts[table.name] = n;
  }
  const totalRows = Object.values(tableCounts).reduce((sum, n) => sum + n, 0);

  const migrationResult = await read("SELECT name FROM d1_migrations ORDER BY name");
  const eventsResult = await read(
    "SELECT sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash FROM security_audit_events ORDER BY sequence");
  const headsResult = await read(
    "SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1");
  const chain = verifySecurityAuditChain(eventsResult.rows, headsResult.rows);
  const fkResult = await read("PRAGMA foreign_key_check");
  assert.equal(fkResult.rows.length, 0, "Remote D1 foreign-key violations detected");

  const report = {
    generatedAt: new Date().toISOString(),
    target: { name: DATABASE_NAME, uuid: DATABASE_ID, identityVerified: true },
    mode: "READ_ONLY",
    sqlPolicy: "SELECT plus PRAGMA foreign_key_check only",
    schemaObjectCount: schemaResult.rows.length,
    applicationTableCount: tables.length,
    tableCounts,
    totalApplicationRows: totalRows,
    appliedMigrations: migrationResult.rows.map(x => x.name),
    securityAuditChain: { verified: true, ...chain },
    foreignKeyCheck: { verified: true, violations: fkResult.rows.length },
    historicalActivity: {
      known: true,
      source: "inspected GitHub Actions job logs; these are operational-history evidence, not inferred from current D1 rows",
      runs: HISTORICAL_RUNS,
    },
    safety: { rowsWritten: 0, changes: 0, migrationsApplied: false, exports: 0, workerDeployments: 0, deletions: 0 },
    comparisonNote: "Current application-row count can be compared with the independently restored backup count (126); equal counts are not a row-by-row equality proof.",
  };
  writeFileSync("disposable-46154399479-integrity-audit.json", JSON.stringify(report, null, 2) + "\n");
  console.log("REMOTE_SECURITY_AUDIT_CHAIN=PASS");
  console.log("REMOTE_FOREIGN_KEY_CHECK=PASS");
  console.log("READ_ONLY_INTEGRITY_REPORT=" + JSON.stringify(report));
  const summary = [
    "# Disposable D1 #2 — read-only integrity audit",
    "",
    "- Identity: **PASS**",
    "- Security audit chain: **PASS** (" + chain.eventCount + " events)",
    "- Remote foreign-key check: **PASS** (0 violations)",
    "- Application tables / rows: **" + tables.length + " / " + totalRows + "**",
    "- Migrations recorded: **" + migrationResult.rows.length + "**",
    "- Historical live-runner activity: **KNOWN** (see run IDs in JSON artifact)",
    "- Writes / changes / migrations / exports / deployments / deletions: **0**",
    "",
    "This is not a row-by-row comparison with the encrypted backup. Matching row totals are count-level evidence only.",
    ""
  ];
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join("\n"));
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
