import assert from "node:assert/strict";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const EXPECTED_ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const PROTECTED_IDS = new Set([
  "db0a27e3-898c-4116-8730-7bd1da0a1a10", // production-like staging: never touch
  "9123b4c4-49b5-411a-a583-a1b3d65aab0d", // verified authenticated roundtrip
]);

assert.equal(ACCOUNT_ID, EXPECTED_ACCOUNT_ID, "Unexpected Cloudflare account");
assert.ok(TOKEN, "D1 read-only token is required");

async function api(path, init = {}, token = TOKEN) {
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
  const normalized = sql.trim().replace(/;\\s*$/, "");
  assert.match(normalized, /^SELECT\\b/i);
  assert.ok(!normalized.includes(";"));
  assert.ok(!/--|\\/\\*/.test(normalized));
  assert.doesNotMatch(normalized, /\\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\\b/i);
}

async function select(databaseId, sql) {
  assertSelectOnly(sql);
  const body = await api(`/accounts/${ACCOUNT_ID}/d1/database/${databaseId}/query`, {
    method: "POST",
    body: JSON.stringify({ sql, params: [] }),
  });
  assert.ok(Array.isArray(body.result) && body.result.length === 1 && body.result[0].success === true,
    "D1 SELECT did not return exactly one successful result");
  return body.result[0].results ?? [];
}

async function listDatabases() {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const body = await api(`/accounts/${ACCOUNT_ID}/d1/database?page=${page}&per_page=100`);
    assert.ok(Array.isArray(body.result), "D1 database listing is not an array");
    all.push(...body.result);
    const info = body.result_info;
    if (!info || page >= Number(info.total_pages ?? 1)) return all;
  }
  throw new Error("D1 database listing exceeded 20 pages; refusing partial inventory");
}

async function listWorkerBindings() {\n  const workerToken = process.env.CLOUDFLARE_WORKER_READ_TOKEN;\n  assert.ok(workerToken, "Workers Scripts Read token is required");
  const body = await api(`/accounts/${ACCOUNT_ID}/workers/scripts`, {}, workerToken);
  assert.ok(Array.isArray(body.result) && body.result.length > 0,
    "Worker script listing unavailable or empty; cannot prove absence of bindings");
  const bindings = new Map();
  for (const worker of body.result) {
    const name = worker.id;
    assert.ok(typeof name === "string" && /^[A-Za-z0-9._-]+$/.test(name), "Unexpected Worker identifier");
    const settings = await api(`/accounts/${ACCOUNT_ID}/workers/scripts/${encodeURIComponent(name)}/settings`, {}, workerToken);
    const list = settings.result?.bindings;
    assert.ok(Array.isArray(list), `Could not inspect bindings for Worker ${name}`);
    for (const binding of list) {
      if (binding.type === "d1" && typeof binding.id === "string") {
        const names = bindings.get(binding.id) ?? [];
        names.push(name);
        bindings.set(binding.id, names);
      }
    }
  }
  return bindings;
}

export function classifyDatabase({ id, name, totalRows, workerRefs }) {
  if (PROTECTED_IDS.has(id)) return "KEEP_PROTECTED";
  if (!name.startsWith("faneva-v2-disposable-")) return "OUT_OF_SCOPE";
  if (workerRefs.length > 0) return "KEEP_WORKER_BOUND";
  if (totalRows > 0) return "REVIEW_NONEMPTY";
  return "DELETE_CANDIDATE_REQUIRES_EXTERNAL_CONFIRMATION";
}

async function auditDatabase(db, workerBindings) {
  assert.ok(typeof db.uuid === "string" && typeof db.name === "string", "Malformed D1 inventory item");
  if (!db.name.startsWith("faneva-v2-disposable-") && !PROTECTED_IDS.has(db.uuid)) {
    return { name: db.name, id: db.uuid, classification: "OUT_OF_SCOPE" };
  }
  if (PROTECTED_IDS.has(db.uuid)) {
    return { name: db.name, id: db.uuid, classification: "KEEP_PROTECTED",
      workerRefs: workerBindings.get(db.uuid) ?? [] };
  }
  const schema = await select(db.uuid,
    "SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
  const tables = schema.filter(row => row?.type === "table" &&
    typeof row.name === "string" && !row.name.startsWith("sqlite_") && !row.name.startsWith("_cf_"))
    .map(row => row.name);
  assert.ok(tables.every(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)), "Unexpected table identifier");
  const rowCounts = {};
  let totalRows = 0;
  for (const table of tables) {
    const result = await select(db.uuid, 'SELECT COUNT(*) AS count FROM "' + table + '"');
    const count = Number(result[0]?.count ?? NaN);
    assert.ok(Number.isSafeInteger(count) && count >= 0, "Invalid aggregate row count");
    rowCounts[table] = count;
    totalRows += count;
  }
  const workerRefs = workerBindings.get(db.uuid) ?? [];
  return {
    name: db.name,
    id: db.uuid,
    createdAt: db.created_at ?? null,
    schemaObjects: schema.length,
    tableCount: tables.length,
    totalRows,
    rowCounts,
    workerRefs,
    classification: classifyDatabase({ id: db.uuid, name: db.name, totalRows, workerRefs }),
  };
}

async function main() {
  const databases = await listDatabases();
  const workerBindings = await listWorkerBindings();
  const candidates = databases.filter(db =>
    db.name?.startsWith("faneva-v2-disposable-") || PROTECTED_IDS.has(db.uuid));
  assert.ok(candidates.length > 0, "No disposable D1 databases found; refusing empty inventory");

  const results = [];
  for (const db of candidates) results.push(await auditDatabase(db, workerBindings));
  const summary = {
    inventory: "COMPLETE",
    accountId: EXPECTED_ACCOUNT_ID,
    databaseCount: databases.length,
    disposableCount: results.length,
    keepProtected: results.filter(x => x.classification === "KEEP_PROTECTED").length,
    keepWorkerBound: results.filter(x => x.classification === "KEEP_WORKER_BOUND").length,
    reviewNonempty: results.filter(x => x.classification === "REVIEW_NONEMPTY").length,
    deleteCandidates: results.filter(x => x.classification === "DELETE_CANDIDATE_REQUIRES_EXTERNAL_CONFIRMATION").length,
    results,
    safety: {
      mode: "SELECT_ONLY",
      noD1WritesOrMigrations: true,
      noWorkerDeployments: true,
      noDeletion: true,
      externalConsumersCannotBeRuledOutByThisAudit: true,
    },
  };
  console.log("BATCH_D1_INVENTORY_JSON=" + JSON.stringify(summary));
  console.log("BATCH_D1_INVENTORY=PASS");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
