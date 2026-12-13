import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertDisposableStagingTarget,
  cleanupAndVerify,
  createFixtureManifest,
} from "./disposable-staging-roundtrip-harness.mjs";

const API = "https://api.cloudflare.com/client/v4";
const WORKER_PORT = 8787;
const WORKER_URL = `http://127.0.0.1:${WORKER_PORT}`;
const PREVIEW_WORKER_NAME = "faneva-v2-staging-api";
function sha256Hex(value) { return createHash("sha256").update(value).digest("hex"); }
function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Required protected environment value is missing: ${name}`);
  return value;
}

export function redactWranglerPreviewOutput(output, secrets = []) {
  let safe = String(output ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) safe = safe.split(secret).join("[REDACTED]");
  }
  return safe
    .replace(/Bearer\s+[^\s"'<>]+/gi, "Bearer [REDACTED]")
    .replace(/(["']?)(api[_-]?token|access[_-]?token|secret|password|bootstrap[_-]?code)\1(\s*[:=]\s*)(["'])(?:(?:\\.)|(?!\4)[^\\])*\4/gi, "$1$2$1$3$4[REDACTED]$4")
    .replace(/(api[_-]?token|access[_-]?token|secret|password|bootstrap[_-]?code)(\s*[:=]\s*)[^\s"',;]+/gi, "$1$2[REDACTED]")
    .slice(-12000);
}
export function classifyWranglerPreviewFailure(output, secrets = []) {
  const safe = redactWranglerPreviewOutput(output, secrets);
  const lower = safe.toLowerCase();
  const failureClass =
    /no such column/.test(lower) ? "SQLITE_NO_SUCH_COLUMN" :
    /no such table/.test(lower) ? "SQLITE_NO_SUCH_TABLE" :
    /unique constraint|constraint failed/.test(lower) ? "SQLITE_CONSTRAINT" :
    /foreign key constraint/.test(lower) ? "SQLITE_FOREIGN_KEY" :
    /syntax error/.test(lower) ? "SQLITE_SYNTAX" :
    /too many sql variables/.test(lower) ? "SQLITE_BIND_PARAMETER_LIMIT" :
    /database is locked|busy/.test(lower) ? "SQLITE_BUSY" :
    /crypto|subtlecrypto|pbkdf2/.test(lower) ? "CRYPTO_RUNTIME_ERROR" :
    /d1_error|sqliteerror/.test(lower) ? "D1_RUNTIME_ERROR" :
    /exception|uncaught|typeerror|referenceerror/.test(lower) ? "WORKER_RUNTIME_EXCEPTION" :
    "NO_WORKER_EXCEPTION_CAPTURED";
  const match = safe.match(/(?:D1_ERROR|SqliteError|TypeError|ReferenceError|Error):/i);
  return Object.freeze({
    failureClass,
    exceptionType: match ? match[0].replace(/:$/, "").toUpperCase() : "NOT_CAPTURED",
  });
}

export function createWranglerLocalPreviewEnv(baseEnv) {
  assert.ok(baseEnv && typeof baseEnv === "object", "Wrangler local preview environment is missing");
  const d1Token = baseEnv.CLOUDFLARE_API_TOKEN;
  const previewToken = baseEnv.CLOUDFLARE_REMOTE_PREVIEW_TOKEN;
  assert.ok(typeof d1Token === "string" && d1Token.length > 0,
    "D1 API token is required for the isolated disposable workflow");
  assert.ok(typeof previewToken === "string" && previewToken.length > 0,
    "Remote preview token is required for the Worker-scoped preview and remote D1 binding");
  // Wrangler uses one API token for both the Worker-scoped preview session and remote D1 binding.
  // Keep the D1 REST credential separate; pass only the combined D1 Edit + selected-Worker Editor
  // credential to the local preview process. This does not create or deploy a Worker.
  const {
    CLOUDFLARE_API_TOKEN: _d1Token,
    CLOUDFLARE_REMOTE_PREVIEW_TOKEN: _previewToken,
    CLOUDFLARE_WORKER_DEPLOY_TOKEN: _legacyWorkerToken,
    ...environment
  } = baseEnv;
  return { ...environment, CLOUDFLARE_API_TOKEN: previewToken };
}

export function validateInputs(input) {
  const target = assertDisposableStagingTarget({
    environment: input.environment,
    databaseName: input.databaseName,
    databaseId: input.databaseId,
    confirmDatabaseName: input.confirmDatabaseName,
    confirmDatabaseId: input.confirmDatabaseId,
    allowLiveWrites: input.allowLiveWrites,
  });
  assert.equal(target.databaseName, "faneva-v2-disposable-47779880941-1",
    "Append-only roundtrip is pinned to the one approved disposable D1 name");
  assert.equal(target.databaseId, "60017657-0fd2-43c7-89d4-cad3be6ebaec",
    "Append-only roundtrip is pinned to the one approved disposable D1 UUID");
  return target;
}

// Cleanup is allowed only after empty-target preflight and fixture setup.
export function buildCustomerStoreAccountFixture(customerId, now, creditLimitMga = 10000) {
  assert.match(customerId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    "Customer store-account fixture requires a UUID customer ID");
  assert.ok(Number.isSafeInteger(now) && now > 0, "Customer store-account fixture timestamp is invalid");
  assert.ok(Number.isSafeInteger(creditLimitMga) && creditLimitMga >= 0,
    "Customer store-account credit limit must be a non-negative MGA integer");
  return {
    sql: "INSERT INTO business_customer_store_accounts(customer_id,store_id,credit_limit_mga,status,version,created_at,updated_at) VALUES(?,'A1',?,'ACTIVE',1,?,?)",
    params: [customerId, creditLimitMga, now, now],
  };
}

export function buildExpiredBootstrapLockQuery(nowSeconds) {
  assert.ok(Number.isSafeInteger(nowSeconds) && nowSeconds > 0,
    "Expired bootstrap quarantine timestamp is invalid");
  return Object.freeze({
    sql: "UPDATE owner_bootstrap SET status='LOCKED' WHERE status='ISSUED' AND expires_at<=? AND expires_at=issued_at+1800 AND failed_attempts=0 AND max_attempts=5 AND consumed_at IS NULL AND consumed_by_principal_id IS NULL",
    params: [nowSeconds],
  });
}

export function shouldVerifyDisposableD1AfterFixture({ migrationsApplied, fixtureStarted }) {
  return migrationsApplied === true && fixtureStarted === true;
}

export async function readExpectedMigrationNames(directory = "migrations") {
  const entries = await readdir(directory, { withFileTypes: true });
  assert.ok(entries.every(entry => entry.isFile() && entry.name.endsWith(".sql")),
    "Migrations directory must contain only SQL migration files");
  const names = entries.map(entry => entry.name).sort();
  const versions = names.map(name => Number(name.slice(0, 4)));
  assert.equal(names.length, 10, "Expected exactly ten reviewed disposable roundtrip migrations");
  assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    "Migration files must contain exactly the contiguous versions 0001 through 0010");
  const approved = [
    "0001_device_registry.sql",
    "0002_owner_bootstrap_sessions.sql",
    "0003_authoritative_business_ledger.sql",
    "0004_auth_credential_hardening.sql",
    "0005_store_attributed_customer_ledger.sql",
    "0006_security_audit_chain.sql",
    "0007_auth_password_hash_iterations.sql",
    "0008_customer_store_accounts.sql",
    "0009_sync_mutation_store_scope.sql",
    "0010_admin_device_recovery.sql",
  ];
  assert.deepEqual(names, approved, "Disposable runner requires the exact reviewed migration set 0001-0010");
  return names;
}

export function verifyEmptyPreMigrationSchema(schemaObjects) {
  assert.ok(Array.isArray(schemaObjects), "D1 sqlite_master preflight result is not an array");
  assert.deepEqual(schemaObjects, [],
    "Disposable D1 must have no pre-existing user schema objects before migrations");
  return true;
}

export async function readExpectedSchemaObjects(directory = "migrations", migrationNames = null) {
  const entries = await readdir(directory, { withFileTypes: true });
  assert.ok(entries.every(entry => entry.isFile() && entry.name.endsWith(".sql")),
    "Migrations directory must contain only SQL migration files");
  const availableNames = entries.map(entry => entry.name).sort();
  const selectedNames = migrationNames ?? availableNames;
  assert.ok(Array.isArray(selectedNames) && selectedNames.length > 0,
    "At least one applied migration is required to derive the expected schema");
  assert.ok(selectedNames.every(name => availableNames.includes(name)),
    "Applied migration history references a missing checked-out SQL file");
  const objects = new Map();
  const pattern = /\bCREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))/gi;
  for (const name of selectedNames) {
    const sql = await readFile(join(directory, name), "utf8");
    for (const match of sql.matchAll(pattern)) {
      const type = match[1].toLowerCase();
      const objectName = match.slice(2).find(Boolean);
      assert.ok(objectName, `Could not parse a schema object name in ${name}`);
      objects.set(`${type}:${objectName}`, { type, name: objectName });
    }
  }
  // Wrangler creates and maintains this table to record the applied migration set.
  objects.set("table:d1_migrations", { type: "table", name: "d1_migrations" });
  return [...objects.values()].sort((a, b) =>
    a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
}

export function verifyExistingMigratedSchema(schemaObjects, expectedNames, appliedRows, expectedSchemaObjects) {
  assert.ok(Array.isArray(schemaObjects), "D1 sqlite_master preflight result is not an array");
  assert.ok(Array.isArray(expectedSchemaObjects), "Expected migration schema manifest is not an array");
  const visibleObjects = schemaObjects.filter(object =>
    typeof object?.name === "string" &&
    !object.name.startsWith("sqlite_") &&
    !object.name.startsWith("_cf_"));
  const normalize = objects => objects.map(({ type, name }) => ({ type, name }))
    .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  const applied = verifyAppliedMigrationPrefix(expectedNames, appliedRows);
  assert.deepEqual(normalize(visibleObjects), normalize(expectedSchemaObjects),
    "Existing Disposable D1 schema does not exactly match the checked-out migration files");
  return Object.freeze({ appliedNames: applied, schemaObjects: visibleObjects.length });
}

export function verifyAppliedMigrationNames(expectedNames, appliedRows) {
  assert.ok(Array.isArray(appliedRows), "D1 migration history is not an array");
  const appliedNames = appliedRows.map(row => row.name).sort();
  assert.deepEqual(appliedNames, [...expectedNames].sort(),
    "D1 applied migration history does not exactly match the checked-out migration files");
  return appliedNames;
}

export function verifyAppliedMigrationPrefix(expectedNames, appliedRows) {
  assert.ok(Array.isArray(appliedRows), "D1 migration history is not an array");
  const appliedNames = appliedRows.map(row => row.name);
  assert.ok(appliedNames.length > 0, "D1 migration history is empty for a non-empty schema");
  assert.ok(appliedNames.length <= expectedNames.length,
    "D1 migration history contains migrations newer than the reviewed runner");
  assert.deepEqual(appliedNames, expectedNames.slice(0, appliedNames.length),
    "D1 applied migration history is not an exact contiguous prefix of reviewed migrations");
  return appliedNames;
}

export function classifyExpiredBootstrapRows(rows, nowSeconds) {
  assert.ok(Array.isArray(rows), "Owner bootstrap preflight result is not an array");
  assert.ok(Number.isSafeInteger(nowSeconds) && nowSeconds > 0, "Current timestamp is invalid");
  const seenIds = new Set();
  return Object.freeze(rows.map(row => {
    assert.equal(typeof row.bootstrap_id, "string");
    assert.ok(row.bootstrap_id.length > 0, "Expired bootstrap identifier is missing");
    assert.ok(!seenIds.has(row.bootstrap_id), "Duplicate owner bootstrap identifier was returned");
    seenIds.add(row.bootstrap_id);
    assert.ok(row.status === "ISSUED" || row.status === "LOCKED",
      "Pre-existing bootstrap must be an unused ISSUED or already LOCKED record");
    const issuedAt = Number(row.issued_at);
    const expiresAt = Number(row.expires_at);
    assert.ok(Number.isSafeInteger(issuedAt) && Number.isSafeInteger(expiresAt),
      "Pre-existing bootstrap timestamps are invalid");
    assert.equal(expiresAt, issuedAt + 1800, "Pre-existing bootstrap lifetime is invalid");
    assert.ok(expiresAt <= nowSeconds, "Pre-existing bootstrap has not expired");
    assert.equal(Number(row.failed_attempts), 0, "Pre-existing bootstrap has unexpected failed attempts");
    assert.equal(Number(row.max_attempts), 5, "Pre-existing bootstrap has unexpected max attempts");
    assert.equal(row.consumed_at, null, "Pre-existing bootstrap must not be consumed");
    assert.equal(row.consumed_by_principal_id, null, "Pre-existing bootstrap must not have a consuming principal");
    return Object.freeze({
      bootstrapId: row.bootstrap_id,
      disposition: row.status === "ISSUED" ? "LOCK_REQUIRED" : "ALREADY_LOCKED",
    });
  }));
}

export function verifySecurityAuditChain(events, heads) {
  assert.ok(Array.isArray(events), "Security audit event read-back is not an array");
  assert.ok(Array.isArray(heads) && heads.length === 1, "Security audit chain must have exactly one head row");
  let previousHash = "0".repeat(64);
  for (let index = 0; index < events.length; index++) {
    const row = events[index];
    assert.equal(Number(row.sequence), index + 1, "Security audit sequence is not contiguous");
    assert.equal(row.previous_hash, previousHash, "Security audit previous hash does not match chain");
    const parsedMetadata = JSON.parse(row.metadata_json);
    const canonicalMetadata = JSON.stringify(Object.fromEntries(
      Object.entries(parsedMetadata).sort(([a], [b]) => a.localeCompare(b)),
    ));
    assert.equal(row.metadata_json, canonicalMetadata, "Security audit metadata is not canonical JSON");
    const canonical = JSON.stringify([
      "FANEVA-SECURITY-AUDIT", 1, row.event_id, row.event_type, Number(row.occurred_at),
      row.actor_principal_id ?? null, row.actor_device_id ?? null,
      row.target_device_id ?? null, row.request_id ?? null, row.outcome,
      row.metadata_json, previousHash,
    ]);
    const expectedHash = sha256Hex(Buffer.from(canonical, "utf8"));
    assert.equal(row.event_hash, expectedHash, "Security audit event SHA-256 mismatch");
    previousHash = expectedHash;
  }
  assert.equal(heads[0].last_event_hash, previousHash, "Security audit head hash does not match final event");
  assert.equal(Number(heads[0].last_sequence), events.length, "Security audit head sequence does not match event count");
  return Object.freeze({ eventCount: events.length, lastSequence: events.length, lastEventHash: previousHash });
}

async function cloudflareRequest(path, options = {}) {
  const token = requireEnv("CLOUDFLARE_API_TOKEN");
  const response = await fetch(API + path, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const errors = Array.isArray(body.errors) ? body.errors.map(x => x.message ?? x.code).join("; ") : "";
    throw new Error(`Cloudflare API request failed (HTTP ${response.status})${errors ? ": " + errors : ""}`);
  }
  return body.result;
}

export function assertPinnedCloudflareAccountId(accountId) {
  assert.equal(accountId, "b348dbb1c44604771fe12727de99b560",
    "Cloudflare account ID does not match the approved isolated V2 account");
  return accountId;
}

async function verifyCloudflareIdentity(accountId, target) {
  // The approved D1-scoped token does not need Account:Read. The protected
  // account ID is pinned above; the D1 identity endpoint enforces D1 access.
  assertPinnedCloudflareAccountId(accountId);
  const database = await cloudflareRequest(`/accounts/${accountId}/d1/database/${target.databaseId}`);
  assert.equal(database.uuid, target.databaseId, "Cloudflare D1 UUID mismatch");
  assert.equal(database.name, target.databaseName, "Cloudflare D1 name mismatch");
  assert.match(database.name, /^faneva-v2-disposable-[a-z0-9-]{8,48}$/,
    "D1 target is not a disposable V2 database");
  return Object.freeze({ accountId, databaseId: database.uuid, databaseName: database.name });
}

async function d1Query(accountId, databaseId, sql, params = []) {
  const result = await cloudflareRequest(`/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: "POST",
    body: JSON.stringify({ sql, params: params.map(value => String(value)) }),
  });
  if (!Array.isArray(result) || result.length !== 1 || result[0].success !== true) {
    throw new Error("Cloudflare D1 query did not return one successful result");
  }
  return result[0];
}

const CLEANUP_COLUMNS = Object.freeze({
  sync_events: ["entity_id", "event_id"],
  sync_entity_versions: ["entity_id"],
  sync_mutations: ["mutation_id", "idempotency_key", "principal_id", "device_id"],
  business_stock_movements: ["movement_id", "reference_id", "product_id", "actor_principal_id"],
  business_customer_ledger: ["ledger_entry_id", "sale_id", "payment_id", "customer_id", "actor_principal_id"],
  business_customer_store_accounts: ["customer_id"],
  business_debt_payments: ["payment_id", "customer_id", "actor_principal_id"],
  business_sale_lines: ["sale_line_id", "sale_id", "product_id"],
  business_sales: ["sale_id", "customer_id", "actor_principal_id"],
  business_transfers: ["transfer_id", "product_id", "actor_principal_id"],
  business_stock: ["product_id"],
  business_customers: ["customer_id"],
  business_products: ["product_id"],
  auth_store_grants: ["principal_id", "granted_by_principal_id"],
  auth_sessions: ["session_id", "principal_id", "device_id"],
  request_nonces: ["nonce", "device_id"],
  auth_login_throttles: ["throttle_key_sha256"],
});

function assertCleanupStep(step) {
  assert.ok(step && Object.hasOwn(CLEANUP_COLUMNS, step.table),
    "Fixture cleanup table is not on the explicit allowlist");
  assert.ok(CLEANUP_COLUMNS[step.table].includes(step.column),
    "Fixture cleanup column is not on the explicit allowlist");
  assert.ok(Array.isArray(step.values) && step.values.length > 0 &&
    step.values.every(value => typeof value === "string" && value.length > 0),
    "Fixture cleanup requires non-empty bound string identifiers");
}

async function cleanupDisposableFixtures(accountId, databaseId, manifest) {
  const adapter = {
    async deleteRows(step) {
      assertCleanupStep(step);
      const placeholders = step.values.map(() => "?").join(",");
      const result = await d1Query(accountId, databaseId,
        `DELETE FROM ${step.table} WHERE ${step.column} IN (${placeholders})`, step.values);
      const changes = Number(result.meta?.changes ?? 0);
      assert.ok(Number.isSafeInteger(changes) && changes >= 0, "D1 fixture delete count is invalid");
    },
    async countRows(step) {
      assertCleanupStep(step);
      const placeholders = step.values.map(() => "?").join(",");
      const result = await d1Query(accountId, databaseId,
        `SELECT COUNT(*) AS count FROM ${step.table} WHERE ${step.column} IN (${placeholders})`, step.values);
      const count = Number(result.results?.[0]?.count);
      assert.ok(Number.isSafeInteger(count) && count >= 0, "D1 fixture residual count is invalid");
      return count;
    },
  };
  return cleanupAndVerify(adapter, manifest);
}

async function resolveFixturePrincipal(accountId, databaseId, manifest) {
  const result = await d1Query(accountId, databaseId,
    "SELECT principal_id,username_normalized,role FROM auth_principals WHERE principal_id=?",
    [manifest.principalId]);
  assert.ok(result.results.length <= 1,
    "More than one principal references this run's GERANT fixture ID; cleanup is blocked for manual review");
  if (result.results.length === 1) {
    assert.equal(result.results[0].username_normalized, manifest.username,
      "Fixture principal username does not match this run manifest");
    assert.equal(result.results[0].role, "GERANT",
      "Fixture principal role is not GERANT; refusing cleanup");
  }
  return manifest;
}

async function verifyCleanupAnchorsAndIntegrity(accountId, databaseId, manifest) {
  const [principal, device, bootstrap, grants, sessions, events, heads, fk] = await Promise.all([
    d1Query(accountId, databaseId,
      "SELECT status,role,username_normalized FROM auth_principals WHERE principal_id=?", [manifest.principalId]),
    d1Query(accountId, databaseId,
      "SELECT status FROM device_registry WHERE device_id=?", [manifest.deviceId]),
    d1Query(accountId, databaseId,
      "SELECT COUNT(*) AS count FROM owner_bootstrap WHERE bootstrap_id=?", [manifest.bootstrapId]),
    d1Query(accountId, databaseId,
      "SELECT COUNT(*) AS count FROM auth_store_grants WHERE principal_id=?", [manifest.principalId]),
    d1Query(accountId, databaseId,
      "SELECT COUNT(*) AS count FROM auth_sessions WHERE principal_id=? AND revoked_at IS NULL", [manifest.principalId]),
    d1Query(accountId, databaseId,
      "SELECT sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash FROM security_audit_events ORDER BY sequence"),
    d1Query(accountId, databaseId,
      "SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1"),
    d1Query(accountId, databaseId, "PRAGMA foreign_key_check"),
  ]);
  assert.ok(principal.results.length <= 1 && device.results.length <= 1,
    "Unexpected GERANT fixture anchor cardinality after cleanup");
  if (principal.results.length === 1 || device.results.length === 1) {
    assert.equal(principal.results.length, 1, "GERANT principal anchor is missing");
    assert.equal(device.results.length, 1, "GERANT device anchor is missing");
    assert.equal(principal.results[0].role, "GERANT");
    assert.equal(principal.results[0].username_normalized, manifest.username);
    assert.equal(principal.results[0].status, "DISABLED", "GERANT principal was not disabled");
    assert.equal(device.results[0].status, "REVOKED", "GERANT device was not revoked");
    assert.equal(Number(grants.results?.[0]?.count ?? -1), 0, "GERANT store grants remain after cleanup");
    assert.equal(Number(sessions.results?.[0]?.count ?? -1), 0, "GERANT sessions remain active after cleanup");
  } else {
    assert.equal(Number(grants.results?.[0]?.count ?? -1), 0);
    assert.equal(Number(sessions.results?.[0]?.count ?? -1), 0);
  }
  assert.equal(Number(bootstrap.results?.[0]?.count ?? -1), 0,
    "Unexpected bootstrap fixture row exists for GERANT test");
  verifySecurityAuditChain(events.results, heads.results);
  assert.equal(fk.results?.length ?? 0, 0, "Foreign-key violations exist after fixture cleanup");
  return Object.freeze({ auditEvents: events.results.length, gerantPrincipalStatus: principal.results[0]?.status ?? "ABSENT",
    gerantDeviceStatus: device.results[0]?.status ?? "ABSENT", grantsRemaining: Number(grants.results?.[0]?.count ?? -1),
    activeSessionsRemaining: Number(sessions.results?.[0]?.count ?? -1), foreignKeyViolations: 0 });
}

function makeSignedRequest(method, pathname, body, deviceId, privateKey, nonce, token) {
  const timestamp = Math.floor(Date.now() / 1000).toString().padStart(10, "0");
  const bytes = Buffer.from(body, "utf8");
  const canonical = [
    "FANEVA-V2-REQUEST", "1", method.toUpperCase(), pathname, timestamp,
    nonce, deviceId, sha256Hex(bytes),
  ].join("\n");
  const signature = sign("sha256", Buffer.from(canonical, "utf8"), privateKey).toString("base64url");
  const headers = {
    "content-type": "application/json",
    "X-Faneva-Device-Id": deviceId,
    "X-Faneva-Timestamp": timestamp,
    "X-Faneva-Nonce": nonce,
    "X-Faneva-Signature": signature,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const init = { method, headers };
  if (method !== "GET") init.body = body;
  return { url: WORKER_URL + pathname, init };
}

async function workerCall(method, pathname, body, deviceId, privateKey, nonce, token) {
  const request = makeSignedRequest(method, pathname, body, deviceId, privateKey, nonce, token);
  const response = await fetch(request.url, request.init);
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
}

async function waitForWorker(child) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null) throw new Error("Wrangler local preview exited before health check");
    try {
      const response = await fetch(WORKER_URL + "/health");
      const payload = await response.json();
      if (response.status === 200 && payload.environment === "staging") return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error("Wrangler local preview health check timed out");
}

export function makeTemporaryWranglerConfig(original, databaseName, databaseId, runId, previewWorkerName = null, previewEntrypoint = "src/index.ts", quarantineToken) {
  assert.ok(typeof quarantineToken === "string" && /^[A-Za-z0-9_-]{43}$/.test(quarantineToken),
    "A fresh 32-byte disposable quarantine token is required for the isolated preview");
  const mainDatabaseName = "faneva-v2-staging-db";
  const mainDatabaseId = "db0a27e3-898c-4116-8730-7bd1da0a1a10";
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!/^faneva-v2-disposable-[a-z0-9-]{8,48}$/.test(databaseName) ||
      !uuidPattern.test(databaseId) || databaseId.toLowerCase() === mainDatabaseId ||
      !uuidPattern.test(runId)) {
    throw new Error("Refusing temporary Wrangler config for a non-disposable or main-staging D1 target");
  }
  const count = (pattern, value) => (value.match(pattern) ?? []).length;
  const d1BlockPattern = /^\s*\[\[d1_databases\]\]\s*$/gm;
  const bindingPattern = /^\s*binding\s*=\s*"DB"\s*$/gm;
  const namePattern = /^name\s*=\s*"[^"]+"\s*$/gm;
  const dbNamePattern = /^\s*database_name\s*=\s*"([^"]+)"\s*$/gm;
  const dbIdPattern = /^\s*database_id\s*=\s*"([^"]+)"\s*$/gm;
  const remoteSettingPattern = /^\s*remote\s*=\s*(?:true|false)\s*$/gm;
  const mainPattern = /^main\s*=\s*"[^"]+"\s*$/gm;
  if (!["src/index.ts", "scripts/disposable-staging-roundtrip-preview-worker.ts"].includes(previewEntrypoint)) {
    throw new Error("Unapproved Wrangler preview entrypoint");
  }
  if (count(mainPattern, original) !== 1 || count(d1BlockPattern, original) !== 1 ||
      count(bindingPattern, original) !== 1 ||
      count(namePattern, original) !== 1 ||
      count(dbNamePattern, original) !== 1 ||
      count(dbIdPattern, original) !== 1 || count(remoteSettingPattern, original) !== 0) {
    throw new Error("Unexpected Wrangler D1 binding layout; refusing automatic rewrite");
  }
  const configuredName = original.match(/^\s*database_name\s*=\s*"([^"]+)"\s*$/m)?.[1];
  const configuredId = original.match(/^\s*database_id\s*=\s*"([^"]+)"\s*$/m)?.[1];
  if (configuredName !== mainDatabaseName || configuredId !== "REPLACE_WITH_VERIFIED_STAGING_DATABASE_ID") {
    throw new Error("Source wrangler.toml does not match the independently pinned main-staging D1; refusing rewrite");
  }
  const generatedPreviewName = `faneva-v2-disposable-preview-${runId.slice(0, 12)}`;
  if (previewWorkerName !== null) {
    assert.equal(previewWorkerName, "faneva-v2-staging-api",
      "Worker-scoped preview must target the existing approved staging Worker");
    const configuredWorkerName = original.match(/^name\s*=\s*"([^"]+)"\s*$/m)?.[1];
    assert.equal(configuredWorkerName, previewWorkerName,
      "Source Wrangler config must already identify the approved existing staging Worker");
  }
  const selectedPreviewName = previewWorkerName ?? generatedPreviewName;
  const rewrittenBase = original
    .replace(mainPattern, `main = "${previewEntrypoint}"`)
    .replace(namePattern, `name = "${selectedPreviewName}"`)
    .replace(dbNamePattern, `database_name = "${databaseName}"`)
    .replace(dbIdPattern, `database_id = "${databaseId}"`)
    .replace(bindingPattern, "$&\nremote = true");
  const rewritten = rewrittenBase.replace(
    /^FANEVA_ENVIRONMENT = "staging"$/m,
    () => `FANEVA_ENVIRONMENT = "staging"\nFANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN = "${quarantineToken}"`,
  );
  assert.equal((rewritten.match(/^FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN = /gm) ?? []).length, 1,
    "Temporary Wrangler config must expose exactly one scoped quarantine token binding");
  const outputMain = rewritten.match(/^main\s*=\s*"[^"]+"\s*$/gm) ?? [];
  const outputWorkerNames = rewritten.match(/^name\s*=\s*"[^"]+"\s*$/gm) ?? [];
  const outputNames = rewritten.match(/^\s*database_name\s*=\s*"[^"]+"\s*$/gm) ?? [];
  const outputIds = rewritten.match(/^\s*database_id\s*=\s*"[^"]+"\s*$/gm) ?? [];
  if (count(remoteSettingPattern, rewritten) !== 1 || rewritten.includes(mainDatabaseId) || rewritten.includes(mainDatabaseName) ||
      outputMain.length !== 1 || outputMain[0] !== `main = "${previewEntrypoint}"` ||
      outputWorkerNames.length !== 1 || outputWorkerNames[0] !== `name = "${selectedPreviewName}"` ||
      outputNames.length !== 1 || !outputNames[0].includes(databaseName) ||
      outputIds.length !== 1 || !outputIds[0].includes(databaseId)) {
    throw new Error("Temporary Wrangler config failed disposable-only post-rewrite verification");
  }
  return rewritten;
}

export function checkResult(result, expectedStatus, label) {
  assert.equal(result.status, expectedStatus, `${label}: unexpected HTTP status; response=${JSON.stringify(result.payload)}`);
  return result.payload;
}

export function decideAdminQuarantine({ principals, unrevokedSessionCount, auditEvents, recoveryEvents = [] }) {
  assert.ok(Array.isArray(principals), "ADMIN principal preflight must be an array");
  assert.ok(principals.length <= 25, "Unexpected historical ADMIN cardinality; manual review required");
  assert.ok(Array.isArray(auditEvents), "ADMIN quarantine audit evidence must be an array");
  assert.ok(Array.isArray(recoveryEvents), "ADMIN recovery audit evidence must be an array");
  const seenPrincipalIds = new Set();
  for (const principal of principals) {
    assert.equal(principal.role, "ADMIN", "Unexpected principal role in ADMIN quarantine preflight");
    assert.equal(typeof principal.principal_id, "string");
    assert.ok(principal.principal_id.length > 0, "ADMIN principal identifier is missing");
    assert.ok(!seenPrincipalIds.has(principal.principal_id), "Duplicate ADMIN principal identifier");
    seenPrincipalIds.add(principal.principal_id);
    assert.ok(principal.status === "ACTIVE" || principal.status === "DISABLED",
      "Historical ADMIN must be ACTIVE or DISABLED");
  }

  const quarantinedPrincipalIds = new Set();
  for (const event of auditEvents) {
    if (event.event_type !== "ADMIN_TEST_PRINCIPAL_DISABLED" || event.outcome !== "SUCCESS") continue;
    let metadata;
    try { metadata = JSON.parse(event.metadata_json); } catch { continue; }
    const principalId = metadata?.principalId ?? metadata?.targetPrincipalId;
    if (typeof principalId === "string") quarantinedPrincipalIds.add(principalId);
  }

  if (principals.length === 0) {
    assert.ok(Number.isSafeInteger(Number(unrevokedSessionCount)) && Number(unrevokedSessionCount) === 0,
      "No historical ADMIN exists but unrevoked ADMIN sessions were found");
    assert.equal(auditEvents.length, 0,
      "No historical ADMIN exists but prior ADMIN quarantine audit evidence remains");
    return Object.freeze({ action: "SKIP_NO_HISTORICAL_ADMIN" });
  }

  const activePrincipals = principals.filter(principal => principal.status === "ACTIVE");
  const disabledPrincipals = principals.filter(principal => principal.status === "DISABLED");

  if (activePrincipals.length > 0) {
    assert.equal(activePrincipals.length, 1,
      "Multiple ACTIVE ADMIN principals; manual review required");
    const active = activePrincipals[0];
    const recovered = recoveryEvents.some(event => {
      if (event.event_type !== "ADMIN_DEVICE_RECOVERY_COMPLETED" ||
          event.outcome !== "SUCCESS" || event.actor_principal_id !== active.principal_id) return false;
      try { return JSON.parse(event.metadata_json)?.targetStatus === "ACTIVE"; } catch { return false; }
    });
    if (recovered) {
      for (const principal of disabledPrincipals) {
        assert.ok(quarantinedPrincipalIds.has(principal.principal_id),
          "Disabled ADMIN has no matching successful quarantine audit event");
      }
      return Object.freeze({ action: "SKIP_PRESERVE_RECOVERED_ADMIN", principalId: active.principal_id });
    }
    assert.equal(principals.length, 1,
      "Active ADMIN with historical principals lacks verified recovery evidence; manual review required");
    return Object.freeze({ action: "QUARANTINE", principalId: active.principal_id });
  }

  assert.ok(Number.isSafeInteger(Number(unrevokedSessionCount)) && Number(unrevokedSessionCount) === 0,
    "Disabled ADMIN still has unrevoked sessions");
  for (const principal of disabledPrincipals) {
    assert.ok(quarantinedPrincipalIds.has(principal.principal_id),
      "Disabled ADMIN has no matching successful quarantine audit event");
  }
  return Object.freeze(principals.length === 1
    ? { action: "SKIP_ALREADY_QUARANTINED", principalId: principals[0].principal_id }
    : { action: "SKIP_ALREADY_QUARANTINED", principalIds: principals.map(principal => principal.principal_id) });
}

export function verifyAppendOnlyBaseline({
  tableCounts, bootstrapRows, events, heads, foreignKeyViolations, nowSeconds,
}) {
  assert.ok(tableCounts && typeof tableCounts === "object" && !Array.isArray(tableCounts),
    "Append-only baseline table counts are missing");
  for (const [table, count] of Object.entries(tableCounts)) {
    assert.match(table, /^[a-z_]+$/);
    assert.ok(Number.isSafeInteger(count) && count >= 0 && count <= 100000,
      "Append-only baseline contains an invalid or unexpectedly large table count");
  }
  assert.ok(Array.isArray(bootstrapRows), "Bootstrap baseline rows are missing");
  assert.ok(Number.isSafeInteger(nowSeconds) && nowSeconds > 0, "Baseline timestamp is invalid");
  for (const row of bootstrapRows) {
    assert.ok(row.status === "ISSUED" || row.status === "LOCKED" || row.status === "CONSUMED",
      "Existing bootstrap row has an unsupported status; refusing append-only test");
    assert.ok(Number(row.expires_at) <= nowSeconds,
      "Existing bootstrap row is not expired; refusing append-only test");
    assert.ok(Number.isSafeInteger(Number(row.failed_attempts)) && Number(row.failed_attempts) >= 0 &&
      Number(row.failed_attempts) <= 5, "Existing bootstrap failure count is invalid");
    assert.equal(Number(row.max_attempts), 5, "Existing bootstrap attempt limit is unexpected");
    if (row.status === "ISSUED") {
      assert.ok(Number.isSafeInteger(Number(row.issued_at)), "Expired ISSUED bootstrap has an invalid issue timestamp");
      assert.equal(Number(row.expires_at), Number(row.issued_at) + 1800,
        "Expired ISSUED bootstrap lifetime is invalid");
      assert.equal(Number(row.failed_attempts), 0,
        "Expired ISSUED bootstrap must not have failed attempts");
      assert.equal(row.consumed_at, null, "Expired ISSUED bootstrap must not be consumed");
      assert.equal(row.consumed_by_principal_id ?? null, null,
        "Expired ISSUED bootstrap must not have a consuming principal");
    }
    if (row.status === "CONSUMED") assert.ok(row.consumed_at !== null,
      "Consumed bootstrap must have a consumption timestamp");
    if (row.status === "LOCKED") assert.equal(row.consumed_at, null,
      "Locked historical bootstrap must not be marked consumed");
  }
  assert.ok(Array.isArray(foreignKeyViolations), "Foreign-key preflight result is missing");
  assert.equal(foreignKeyViolations.length, 0,
    "Existing disposable D1 has foreign-key violations; refusing append-only test");
  const chain = verifySecurityAuditChain(events, heads);
  return Object.freeze({
    tableCount: Object.keys(tableCounts).length,
    existingBootstrapRows: bootstrapRows.length,
    auditEventCount: chain.eventCount,
    foreignKeyViolations: 0,
  });
}
async function main() {
  const target = validateInputs({
    environment: requireEnv("INPUT_ENVIRONMENT"),
    databaseName: requireEnv("INPUT_DATABASE_NAME"),
    databaseId: requireEnv("INPUT_DATABASE_ID"),
    confirmDatabaseName: requireEnv("INPUT_CONFIRM_DATABASE_NAME"),
    confirmDatabaseId: requireEnv("INPUT_CONFIRM_DATABASE_ID"),
    allowLiveWrites: requireEnv("INPUT_ALLOW_LIVE_WRITES"),
  });
  // Validate the D1-only credential before any D1 write or remote binding connection.
  createWranglerLocalPreviewEnv(process.env);
  const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID");
  assert.match(accountId, /^[0-9a-f]{32}$/i, "Cloudflare account ID format is invalid");
  const identity = await verifyCloudflareIdentity(accountId, target);
  console.log("DISPOSABLE_D1_ACCOUNT_AND_DATABASE_IDENTITY=PASS");

  const runId = crypto.randomUUID();
  const quarantineToken = randomBytes(32).toString("base64url");
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const deviceId = `dev_${sha256Hex(spki)}`;
  const username = `rt_gerant_${runId.replaceAll("-", "").slice(0, 12)}`;
  const manifestBase = await createFixtureManifest(runId, { deviceId, username, requestNonceCount: 12 });
  const password = randomBytes(24).toString("base64url");
  const nonces = [...manifestBase.requestNonces];
  const nextNonce = () => {
    const nonce = nonces.shift();
    if (!nonce) throw new Error("Fixture request nonce manifest exhausted");
    return nonce;
  };

  const tempDir = await mkdtemp(join(tmpdir(), "faneva-disposable-d1-"));
  const configPath = join(process.cwd(), ".wrangler-disposable-" + runId + ".toml");
  let preview = null;
  let migrationsApplied = false;
  let fixtureStarted = false;
  let manifest = {
    ...manifestBase,
    username,
  };
  let testFailure = null;
  let cleanupFailure = null;
  let previewLog = "";

  try {
    const originalConfig = await readFile("wrangler.toml", "utf8");
    await writeFile(configPath, makeTemporaryWranglerConfig(
      originalConfig, identity.databaseName, identity.databaseId, runId, PREVIEW_WORKER_NAME,
      "scripts/disposable-staging-roundtrip-preview-worker.ts", quarantineToken,
    ), { mode: 0o600 });
    const expectedMigrationNames = await readExpectedMigrationNames();

    // Read-only preflight supports exactly two safe states:
    // (1) an empty target, where Wrangler applies the ten reviewed migrations;
    // (2) an already-migrated target whose full schema and migration history
    // exactly match the checked-out SQL files. No schema mutation or reset is
    // attempted for any other state. Cloudflare-owned _cf_* objects are ignored.
    const preMigrationSchema = await d1Query(accountId, identity.databaseId,
      "SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
    const visibleSchema = preMigrationSchema.results.filter(object =>
      typeof object?.name === "string" && !object.name.startsWith("_cf_"));
    if (visibleSchema.length === 0) {
      throw new Error("Append-only roundtrip requires the existing reviewed schema; migrations are prohibited");
    }
    const migrationHistory = await d1Query(accountId, identity.databaseId,
      "SELECT name FROM d1_migrations ORDER BY name");
    const appliedNames = verifyAppliedMigrationPrefix(expectedMigrationNames, migrationHistory.results);
    assert.deepEqual(appliedNames, expectedMigrationNames,
      "Append-only roundtrip requires all ten reviewed migrations already applied");
    const expectedSchema = await readExpectedSchemaObjects("migrations", appliedNames);
    verifyExistingMigratedSchema(visibleSchema, expectedMigrationNames,
      migrationHistory.results, expectedSchema);
    migrationsApplied = true; // Gate post-fixture verification; no migration is executed.
    console.log("DISPOSABLE_D1_EXISTING_SCHEMA_AND_ALL_MIGRATIONS_VERIFIED=PASS");
    console.log("DISPOSABLE_D1_MIGRATION_SET_EXACT_MATCH=PASS");

    // Append-only mode preserves all pre-existing auth/business rows.
    // Require quarantined historical bootstraps, an intact audit chain, and no FK violations.
    const bootstrapRows = await d1Query(accountId, identity.databaseId,
      "SELECT status,issued_at,expires_at,failed_attempts,max_attempts,consumed_at,consumed_by_principal_id FROM owner_bootstrap ORDER BY issued_at");
    const tableNames = [
      "owner_bootstrap", "auth_principals", "auth_sessions", "auth_store_grants",
      "device_registry", "request_nonces", "auth_login_throttles", "business_products",
      "business_customers", "business_customer_store_accounts", "business_stock",
      "business_sales", "business_sale_lines", "business_customer_ledger",
      "business_debt_payments", "business_transfers", "business_stock_movements",
      "sync_events", "sync_mutations", "sync_entity_versions", "security_audit_events",
    ];
    const baselineCounts = {};
    for (const table of tableNames) {
      const result = await d1Query(accountId, identity.databaseId,
        `SELECT COUNT(*) AS count FROM ${table}`);
      baselineCounts[table] = Number(result.results?.[0]?.count ?? NaN);
    }
    const [baselineEvents, baselineHead, baselineFk] = await Promise.all([
      d1Query(accountId, identity.databaseId,
        "SELECT sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash FROM security_audit_events ORDER BY sequence"),
      d1Query(accountId, identity.databaseId,
        "SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1"),
      d1Query(accountId, identity.databaseId, "PRAGMA foreign_key_check"),
    ]);
    verifyAppendOnlyBaseline({
      tableCounts: baselineCounts,
      bootstrapRows: bootstrapRows.results,
      events: baselineEvents.results,
      heads: baselineHead.results,
      foreignKeyViolations: baselineFk.results,
      nowSeconds: Math.floor(Date.now() / 1000),
    });
    console.log("DISPOSABLE_D1_APPEND_ONLY_BASELINE=PASS");
    console.log("DISPOSABLE_D1_EXISTING_ROWS_PRESERVED=" + JSON.stringify(baselineCounts));
    console.log("DISPOSABLE_D1_BASELINE_AUDIT_CHAIN_AND_FK=PASS");

    preview = spawn("npx", ["--yes", "wrangler@4.168.0", "dev", "--ip", "127.0.0.1",
      "--port", String(WORKER_PORT), "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
      // Isolate Wrangler and its workerd descendants so timeout/error cleanup
      // can terminate the entire preview process tree on the Linux runner.
      detached: process.platform !== "win32",
      // Worker code runs locally; only the explicitly pinned disposable D1 binding is remote.
      // No temporary Worker is created or deployed, so Workers Scripts permissions are unnecessary.
      env: {
        ...createWranglerLocalPreviewEnv(process.env),
        FANEVA_ENVIRONMENT: "staging",
        FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN: quarantineToken,
      },
    });
    preview.stdout.on("data", chunk => { previewLog = (previewLog + chunk.toString()).slice(-12000); });
    preview.stderr.on("data", chunk => { previewLog = (previewLog + chunk.toString()).slice(-12000); });
    try {
      await waitForWorker(preview);
    } catch (error) {
      // Wrangler output is diagnostic data, never trusted as safe for CI logs.
      // Redact protected values and common credential forms before emitting it.
      const safeLog = redactWranglerPreviewOutput(previewLog, [
        process.env.CLOUDFLARE_API_TOKEN,
        process.env.CLOUDFLARE_REMOTE_PREVIEW_TOKEN,
        process.env.CLOUDFLARE_WORKER_DEPLOY_TOKEN,
        process.env.CLOUDFLARE_ACCOUNT_ID,
        quarantineToken,
      ]);
      console.error("DISPOSABLE_D1_WRANGLER_PREVIEW_DIAGNOSTIC=" + JSON.stringify({
        failure: error instanceof Error ? error.message : "unknown preview failure",
        exitCode: preview.exitCode,
        signalCode: preview.signalCode,
        output: safeLog || "[Wrangler produced no captured output]",
      }));
      throw error;
    }
    console.log("DISPOSABLE_D1_REMOTE_PREVIEW_HEALTH=PASS");
    // From this point onward the selected disposable D1 may be mutated; ensure
    // the finally block performs the read-only audit/FK verification even if a
    // guarded quarantine or subsequent fixture insert fails.
    fixtureStarted = true;
    // Quarantine only expired, unused, zero-attempt ISSUED rows; never touch
    // active, consumed, attempted, malformed, or otherwise historical records.
    const quarantineNow = Math.floor(Date.now() / 1000);
    const quarantineQuery = buildExpiredBootstrapLockQuery(quarantineNow);
    const quarantineResult = await d1Query(accountId, identity.databaseId,
      quarantineQuery.sql, quarantineQuery.params);
    const remainingExpiredIssued = await d1Query(accountId, identity.databaseId,
      "SELECT COUNT(*) AS count FROM owner_bootstrap WHERE status='ISSUED' AND expires_at<=? AND expires_at=issued_at+1800 AND failed_attempts=0 AND max_attempts=5 AND consumed_at IS NULL AND consumed_by_principal_id IS NULL",
      [quarantineNow]);
    assert.equal(Number(remainingExpiredIssued.results?.[0]?.count ?? -1), 0,
      "Expired unused ISSUED bootstrap rows remain after guarded quarantine");
    console.log("DISPOSABLE_D1_EXPIRED_BOOTSTRAPS_QUARANTINED=" +
      Number(quarantineResult.meta?.changes ?? 0));

    // Quarantine is idempotent across the dedicated preflight step and this
    // roundtrip runner. If the sole historical ADMIN is already DISABLED,
    // require zero unrevoked sessions and a matching successful audit event;
    // then continue without calling the quarantine endpoint again.
    const [adminPrincipals, unrevokedAdminSessions, quarantineAuditEvents, recoveryAuditEvents] = await Promise.all([
      d1Query(accountId, identity.databaseId,
        "SELECT principal_id,username_normalized,role,status FROM auth_principals WHERE role='ADMIN' ORDER BY created_at,principal_id"),
      d1Query(accountId, identity.databaseId,
        "SELECT COUNT(*) AS count FROM auth_sessions s JOIN auth_principals p ON p.principal_id=s.principal_id WHERE p.role='ADMIN' AND s.revoked_at IS NULL"),
      d1Query(accountId, identity.databaseId,
        "SELECT event_type,outcome,metadata_json FROM security_audit_events WHERE event_type='ADMIN_TEST_PRINCIPAL_DISABLED' AND outcome='SUCCESS' ORDER BY sequence"),
      d1Query(accountId, identity.databaseId,
        "SELECT event_type,outcome,actor_principal_id,metadata_json FROM security_audit_events WHERE event_type='ADMIN_DEVICE_RECOVERY_COMPLETED' AND outcome='SUCCESS' ORDER BY sequence"),
    ]);
    const quarantineDecision = decideAdminQuarantine({
      principals: adminPrincipals.results,
      unrevokedSessionCount: Number(unrevokedAdminSessions.results?.[0]?.count ?? -1),
      auditEvents: quarantineAuditEvents.results,
      recoveryEvents: recoveryAuditEvents.results,
    });
    // This GERANT test depends on the already-recovered ACTIVE ADMIN as grantor.
    // Refuse every other decision before any ADMIN mutation can occur.
    assert.equal(quarantineDecision.action, "SKIP_PRESERVE_RECOVERED_ADMIN",
      "GERANT fixture requires the verified recovered ACTIVE ADMIN; no ADMIN may be quarantined");

    if (quarantineDecision.action === "QUARANTINE") {
      const username = String(adminPrincipals.results[0].username_normalized ?? "");
      assert.ok(username === "admin" || /^rt_admin_[a-z0-9_]{1,32}$/.test(username),
        "Active ADMIN is not the original or a known disposable roundtrip principal");
      const activeSessions = await d1Query(accountId, identity.databaseId,
        "SELECT s.expires_at,s.revoked_at,s.device_key_version,d.status AS device_status,d.key_version AS current_key_version FROM auth_sessions s LEFT JOIN device_registry d ON d.device_id=s.device_id WHERE s.principal_id=? AND s.revoked_at IS NULL ORDER BY s.created_at",
        [quarantineDecision.principalId]);
      const now = Math.floor(Date.now() / 1000);
      assert.ok(activeSessions.results.length <= 5,
        "Unexpected ADMIN session count; refusing mutation");
      // Zero unrevoked sessions is valid; LEFT JOIN ensures orphaned sessions
      // remain visible and fail the device/key checks below.
      for (const row of activeSessions.results) {
        assert.ok(Number(row.expires_at) > now);
        assert.equal(row.device_status, "ACTIVE");
        assert.equal(Number(row.device_key_version), Number(row.current_key_version));
      }
      const adminQuarantineResponse = await fetch(WORKER_URL + "/__internal/disposable/admin-quarantine", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${quarantineToken}`,
        },
        body: JSON.stringify({
          databaseName: identity.databaseName,
          databaseId: identity.databaseId,
          principalId: quarantineDecision.principalId,
        }),
      });
      const adminQuarantine = await adminQuarantineResponse.json().catch(() => ({}));
      assert.equal(adminQuarantineResponse.status, 200,
        "Guarded disposable ADMIN quarantine failed: " + JSON.stringify(adminQuarantine));
      assert.equal(adminQuarantine.result, "SUCCESS");
      assert.equal(adminQuarantine.principalStatus, "DISABLED");
      assert.equal(adminQuarantine.auditEventPersisted, true);
      assert.ok(Number.isSafeInteger(adminQuarantine.sessionsRevoked) &&
        adminQuarantine.sessionsRevoked >= 0, "ADMIN session revocation count is invalid");
      console.log("DISPOSABLE_D1_EXISTING_ADMIN_QUARANTINE=APPLIED");
      console.log("DISPOSABLE_D1_EXISTING_ADMIN_SESSIONS_REVOKED=" + adminQuarantine.sessionsRevoked);
      console.log("DISPOSABLE_D1_ADMIN_QUARANTINE_AUDIT_EVENT=PASS");
    } else if (quarantineDecision.action === "SKIP_ALREADY_QUARANTINED") {
      console.log("DISPOSABLE_D1_EXISTING_ADMIN_QUARANTINE=ALREADY_VERIFIED; SKIPPED");
    } else if (quarantineDecision.action === "SKIP_PRESERVE_RECOVERED_ADMIN") {
      const recoveredSessions = await d1Query(accountId, identity.databaseId,
        "SELECT s.expires_at,s.revoked_at,s.device_key_version,d.status AS device_status,d.key_version AS current_key_version FROM auth_sessions s LEFT JOIN device_registry d ON d.device_id=s.device_id WHERE s.principal_id=? AND s.revoked_at IS NULL ORDER BY s.created_at",
        [quarantineDecision.principalId]);
      assert.ok(recoveredSessions.results.length <= 5,
        "Unexpected recovered ADMIN session count; manual review required");
      for (const row of recoveredSessions.results) {
        assert.ok(Number(row.expires_at) > 0);
        assert.equal(row.device_status, "ACTIVE");
        assert.equal(Number(row.device_key_version), Number(row.current_key_version));
      }
      console.log("DISPOSABLE_D1_RECOVERED_ADMIN=PRESERVED; NO_QUARANTINE");
      console.log("DISPOSABLE_D1_RECOVERED_ADMIN_SESSIONS_VERIFIED=" + recoveredSessions.results.length);
    } else {
      console.log("DISPOSABLE_D1_NO_HISTORICAL_ADMIN=SAFE_BASELINE; NO_OP");
    }
    console.log("DISPOSABLE_D1_EXISTING_ADMIN_QUARANTINE_GATE=PASS");

    // Create one isolated GERANT fixture with exactly one A1 grant.
    // The recovered ACTIVE ADMIN is only the grantor; it is never modified.
    assert.equal(quarantineDecision.action, "SKIP_PRESERVE_RECOVERED_ADMIN",
      "Disposable GERANT fixture requires the verified recovered ACTIVE ADMIN to remain preserved");
    const fixtureResponse = await fetch(WORKER_URL + "/__internal/disposable/gerant-fixture", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + quarantineToken,
      },
      body: JSON.stringify({
        databaseName: identity.databaseName,
        databaseId: identity.databaseId,
        principalId: manifest.principalId,
        username,
        password,
        deviceId,
        publicKeySpkiB64Url: spki.toString("base64url"),
        grantedByPrincipalId: quarantineDecision.principalId,
      }),
    });
    const fixture = await fixtureResponse.json().catch(() => ({}));
    assert.equal(fixtureResponse.status, 200,
      "Guarded disposable GERANT fixture creation failed: " + JSON.stringify(fixture));
    assert.equal(fixture.result, "SUCCESS");
    assert.equal(fixture.role, "GERANT");
    assert.deepEqual(fixture.storeIds, ["A1"]);
    assert.equal(fixture.deviceStatus, "ACTIVE");
    console.log("DISPOSABLE_D1_GERANT_FIXTURE_A1_ONLY=PASS");

    const loginBody = JSON.stringify({ username, password });
    const login = await workerCall("POST", "/v1/auth/login", loginBody,
      deviceId, privateKey, nextNonce());
    const loginJson = checkResult(login, 200, "GERANT login");
    const accessToken = loginJson.session?.accessToken;
    assert.match(accessToken ?? "", /^[A-Za-z0-9_-]{43}$/);
    assert.equal(loginJson.principal?.role, "GERANT");
    assert.deepEqual(loginJson.principal?.storeIds, ["A1"]);
    console.log("DISPOSABLE_D1_GERANT_LOGIN=PASS");

    const session = await workerCall("GET", "/v1/auth/session", "",
      deviceId, privateKey, nextNonce(), accessToken);
    const sessionJson = checkResult(session, 200, "authenticated session validation");
    assert.equal(sessionJson.principal?.role, "GERANT");
    assert.deepEqual(sessionJson.principal?.storeIds, ["A1"]);
    console.log("DISPOSABLE_D1_AUTHENTICATED_GERANT_SESSION=PASS");

    const now = Math.floor(Date.now() / 1000);
    await d1Query(accountId, identity.databaseId,
      "INSERT INTO business_products(product_id,product_code,name,category,purchase_price_mga,selling_price_mga,is_active,version,created_at,updated_at) VALUES(?,?,?,'TEST',500,1000,1,1,?,?)",
      [manifest.productId, `RT-${runId.slice(0, 8)}`, "Disposable roundtrip product", now, now]);
    await d1Query(accountId, identity.databaseId,
      "INSERT INTO business_customers(customer_id,display_name,phone,address,credit_limit_mga,version,created_at,updated_at) VALUES(?,?, '', '', 10000,1,?,?)",
      [manifest.customerId, "Disposable roundtrip customer", now, now]);
    const customerStoreAccount = buildCustomerStoreAccountFixture(manifest.customerId, now);
    await d1Query(accountId, identity.databaseId, customerStoreAccount.sql, customerStoreAccount.params);
    await d1Query(accountId, identity.databaseId,
      "INSERT INTO business_stock(store_id,product_id,quantity,version,updated_at) VALUES('A1',?,20,1,?),('A2',?,5,1,?)",
      [manifest.productId, now, manifest.productId, now]);
    console.log("DISPOSABLE_D1_FIXTURE_MASTER_DATA=PASS");

    const saleMutation = {
      mutationId: manifest.mutationIds[0], idempotencyKey: manifest.idempotencyKeys[0],
      entityType: "SALE", action: "CREATE", entityId: manifest.saleId, expectedVersion: 0, storeId: "A1",
      payload: { saleNumber: `RT-${runId.slice(0, 12)}`, storeId: "A1", customerId: manifest.customerId,
        saleType: "CREDIT", paidMga: 0, paymentMethod: "CASH",
        items: [{ productId: manifest.productId, quantity: 2 }] },
    };
    const push = async mutation => workerCall("POST", "/v1/sync/push",
      JSON.stringify({ protocolVersion: 1, mutations: [mutation] }), deviceId, privateKey, nextNonce(), accessToken);
    const saleResponse = await push(saleMutation);
    const saleResult = checkResult(saleResponse, 200, "SALE push");
    const saleOutcome = saleResult.results?.[0] ?? null;
    console.log("DISPOSABLE_D1_SALE_RESPONSE=" + JSON.stringify({
      httpStatus: saleResponse.status,
      status: typeof saleOutcome?.status === "string" ? saleOutcome.status : "UNKNOWN",
      errorCode: typeof saleOutcome?.error === "string" && /^[A-Z0-9_]+$/.test(saleOutcome.error)
        ? saleOutcome.error : "NONE",
    }));
    assert.equal(saleOutcome?.status, "APPLIED", "SALE was not applied");
    const saleReplay = checkResult(await push(saleMutation), 200, "SALE idempotency replay");
    assert.equal(saleReplay.results?.[0]?.status, "APPLIED");
    assert.equal(saleReplay.results?.[0]?.replayed, true, "SALE replay did not return the stored response");
    console.log("DISPOSABLE_D1_AUTHENTICATED_SALE_AND_REPLAY=PASS");

    const transferMutation = {
      mutationId: manifest.mutationIds[1], idempotencyKey: manifest.idempotencyKeys[1],
      entityType: "TRANSFER", action: "CREATE", entityId: manifest.transferId, expectedVersion: 0, storeId: "A1",
      payload: { productId: manifest.productId, fromStoreId: "A1", toStoreId: "A2",
        quantity: 3, reason: "disposable GERANT scope denial probe" },
    };
    const transferResult = checkResult(await push(transferMutation), 200, "GERANT TRANSFER authorization");
    assert.equal(transferResult.results?.[0]?.status, "REJECTED");
    assert.equal(transferResult.results?.[0]?.error, "STORE_ACCESS_DENIED");
    console.log("DISPOSABLE_D1_GERANT_CROSS_STORE_TRANSFER_DENIED=PASS");

    const paymentMutation = {
      mutationId: manifest.mutationIds[2], idempotencyKey: manifest.idempotencyKeys[2],
      entityType: "DEBT_PAYMENT", action: "CREATE", entityId: manifest.paymentId, expectedVersion: 0, storeId: "A1",
      payload: { customerId: manifest.customerId, amountMga: 500, paymentMethod: "CASH",
        note: "disposable GERANT ADMIN-only denial probe" },
    };
    const paymentResult = checkResult(await push(paymentMutation), 200, "GERANT debt payment authorization");
    assert.equal(paymentResult.results?.[0]?.status, "REJECTED");
    assert.equal(paymentResult.results?.[0]?.error, "PERMISSION_DENIED");
    console.log("DISPOSABLE_D1_GERANT_ADMIN_ONLY_DEBT_PAYMENT_DENIED=PASS");

    const pullBody = JSON.stringify({ afterCursor: 0, limit: 200, storeId: "A1" });
    const pull = checkResult(await workerCall("POST", "/v1/sync/pull", pullBody,
      deviceId, privateKey, nextNonce(), accessToken), 200, "authenticated GERANT sync pull");
    assert.ok(Array.isArray(pull.events));
    assert.ok(pull.events.some(event => event.entityType === "SALE" && event.entityId === manifest.saleId));
    assert.ok(!pull.events.some(event => event.entityType === "TRANSFER" && event.entityId === manifest.transferId));
    assert.ok(!pull.events.some(event => event.entityType === "DEBT_PAYMENT" && event.entityId === manifest.paymentId));
    console.log("DISPOSABLE_D1_AUTHENTICATED_GERANT_PULL_A1_SCOPE=PASS");

    const saleCount = await d1Query(accountId, identity.databaseId,
      "SELECT COUNT(*) AS count FROM business_sales WHERE sale_id=?", [manifest.saleId]);
    const transferCount = await d1Query(accountId, identity.databaseId,
      "SELECT COUNT(*) AS count FROM business_transfers WHERE transfer_id=?", [manifest.transferId]);
    const paymentCount = await d1Query(accountId, identity.databaseId,
      "SELECT COUNT(*) AS count FROM business_debt_payments WHERE payment_id=?", [manifest.paymentId]);
    const mutationCount = await d1Query(accountId, identity.databaseId,
      "SELECT COUNT(*) AS count FROM sync_mutations WHERE principal_id=? AND device_id=? AND idempotency_key IN (?,?,?)",
      [manifest.principalId, deviceId, ...manifest.idempotencyKeys]);
    const eventCount = await d1Query(accountId, identity.databaseId,
      "SELECT COUNT(*) AS count FROM sync_events WHERE entity_id IN (?,?,?)",
      [manifest.saleId, manifest.transferId, manifest.paymentId]);
    const debt = await d1Query(accountId, identity.databaseId,
      "SELECT COALESCE(SUM(delta_mga),0) AS balance FROM business_customer_ledger WHERE customer_id=?", [manifest.customerId]);
    const stock = await d1Query(accountId, identity.databaseId,
      "SELECT store_id,quantity FROM business_stock WHERE product_id=? ORDER BY store_id", [manifest.productId]);
    assert.equal(saleCount.results?.[0]?.count, 1, "SALE must be persisted once");
    assert.equal(transferCount.results?.[0]?.count, 0, "GERANT cross-store transfer must not be persisted");
    assert.equal(paymentCount.results?.[0]?.count, 0, "GERANT ADMIN-only debt payment must not be persisted");
    assert.equal(Number(mutationCount.results?.[0]?.count), 3, "Exactly three durable idempotency records must exist");
    assert.equal(Number(eventCount.results?.[0]?.count), 1, "Only the authorized SALE event must exist");
    assert.equal(Number(debt.results?.[0]?.balance), 2000, "GERANT credit sale ledger balance is incorrect");
    assert.deepEqual(stock.results?.map(row => [row.store_id, Number(row.quantity)]), [["A1", 18], ["A2", 5]]);
    console.log("DISPOSABLE_D1_BUSINESS_STATE_AND_IDEMPOTENCY_READBACK=PASS");
  } catch (error) {
    testFailure = error;
  } finally {
    if (shouldVerifyDisposableD1AfterFixture({ migrationsApplied, fixtureStarted })) {
      let auditFailure = null;
      let auditVerified = false;
      try {
        const [events, heads, fk] = await Promise.all([
          d1Query(accountId, identity.databaseId,
            "SELECT sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash FROM security_audit_events ORDER BY sequence"),
          d1Query(accountId, identity.databaseId,
            "SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1"),
          d1Query(accountId, identity.databaseId, "PRAGMA foreign_key_check"),
        ]);
        verifySecurityAuditChain(events.results, heads.results);
        assert.equal(fk.results?.length ?? 0, 0, "Foreign-key violations exist before disposable cleanup");
        auditVerified = true;
        console.log("DISPOSABLE_D1_SECURITY_AUDIT_CHAIN_VERIFIED=PASS");
      } catch (error) {
        auditFailure = error;
      }
      console.log("DISPOSABLE_D1_FIXTURE_CLEANUP_GATE=ENABLED; DATABASE_PRESERVED");
      if (!auditVerified) {
        cleanupFailure = new Error("Pre-cleanup audit chain or foreign-key verification failed; fixture rows preserved for investigation");
      }
      if (auditFailure && !cleanupFailure) cleanupFailure = auditFailure;
      if (auditVerified) {
        try {
          manifest = await resolveFixturePrincipal(accountId, identity.databaseId, manifest);
          const gerantCleanupResponse = await fetch(WORKER_URL + "/__internal/disposable/gerant-cleanup", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + quarantineToken,
            },
            body: JSON.stringify({
              databaseName: identity.databaseName,
              databaseId: identity.databaseId,
              principalId: manifest.principalId,
              deviceId: manifest.deviceId,
            }),
          });
          const gerantCleanup = await gerantCleanupResponse.json().catch(() => ({}));
          assert.equal(gerantCleanupResponse.status, 200,
            "Guarded GERANT fixture quarantine failed: " + JSON.stringify(gerantCleanup));
          assert.ok(gerantCleanup.result === "SUCCESS" || gerantCleanup.result === "NO_FIXTURE");
          if (gerantCleanup.result === "SUCCESS") {
            assert.equal(gerantCleanup.principalStatus, "DISABLED");
            assert.equal(gerantCleanup.deviceStatus, "REVOKED");
            assert.equal(gerantCleanup.auditEventPersisted, true);
          }
          console.log("DISPOSABLE_D1_GERANT_FIXTURE_DISABLED_AND_DEVICE_REVOKED=PASS");
          const cleanup = await cleanupDisposableFixtures(accountId, identity.databaseId, manifest);
          assert.equal(cleanup.status, "CLEANUP_VERIFIED");
          assert.equal(cleanup.residualRows, 0);
          const integrity = await verifyCleanupAnchorsAndIntegrity(accountId, identity.databaseId, manifest);
          console.log("DISPOSABLE_D1_FIXTURE_CLEANUP=VERIFIED");
          console.log("DISPOSABLE_D1_IMMUTABLE_AUDIT_ANCHORS=PRESERVED");
          console.log("DISPOSABLE_D1_POST_CLEANUP_AUDIT_AND_FK=PASS");
          console.log("DISPOSABLE_D1_POST_CLEANUP_COUNTS=" + JSON.stringify(integrity));
        } catch (error) {
          cleanupFailure = error;
        }
      }
    }
    if (preview) {
      const child = preview;
      const signalTree = signal => {
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch {}
      };
      await new Promise(resolve => {
        let settled = false;
        const finish = () => { if (!settled) { settled = true; clearTimeout(timeout); resolve(); } };
        const timeout = setTimeout(() => { signalTree("SIGKILL"); finish(); }, 5000);
        child.once("exit", finish);
        signalTree("SIGTERM");
      });
      preview = null;
    }
    await rm(tempDir, { recursive: true, force: true });
    await rm(configPath, { force: true });
  }

  const safeFailure = error => redactWranglerPreviewOutput(
    error instanceof Error ? (error.stack || error.message) : String(error),
    [process.env.CLOUDFLARE_API_TOKEN, process.env.CLOUDFLARE_REMOTE_PREVIEW_TOKEN,
      process.env.CLOUDFLARE_WORKER_DEPLOY_TOKEN, process.env.CLOUDFLARE_ACCOUNT_ID, quarantineToken],
  );
  if (testFailure || cleanupFailure) {
    console.error("DISPOSABLE_D1_FAILURE_DIAGNOSTICS=" + JSON.stringify({
      testFailure: testFailure ? safeFailure(testFailure) : null,
      cleanupFailure: cleanupFailure ? safeFailure(cleanupFailure) : null,
    }));
  }
  if (testFailure && cleanupFailure) throw new AggregateError([testFailure, cleanupFailure],
    "Authenticated round-trip failed and cleanup was not verified");
  if (cleanupFailure) throw cleanupFailure;
  if (testFailure) throw testFailure;
  console.log("DISPOSABLE_D1_AUTHENTICATED_ROUNDTRIP=SUCCESS");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
