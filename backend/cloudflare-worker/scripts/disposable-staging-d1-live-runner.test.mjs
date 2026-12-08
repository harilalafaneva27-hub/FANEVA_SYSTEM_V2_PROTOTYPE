import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateInputs, makeTemporaryWranglerConfig, checkResult, shouldVerifyDisposableD1AfterFixture, createRestCleanupAdapter, readExpectedMigrationNames, readExpectedSchemaObjects, verifyAppliedMigrationNames, verifyAppliedMigrationPrefix, classifyExpiredBootstrapRows, verifyEmptyPreMigrationSchema, verifyExistingMigratedSchema, assertPinnedCloudflareAccountId, redactWranglerPreviewOutput, createWranglerLocalPreviewEnv, buildCustomerStoreAccountFixture } from "./disposable-staging-d1-live-runner.mjs";
import { buildCleanupPlan, cleanupAndVerify, createFixtureManifest } from "./disposable-staging-roundtrip-harness.mjs";


test("accepts exactly the nine contiguous reviewed SQL migrations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "faneva-migrations-"));
  try {
    for (const name of [
      "0001_device_registry.sql",
      "0002_owner_bootstrap_sessions.sql",
      "0003_authoritative_business_ledger.sql",
      "0004_auth_credential_hardening.sql",
      "0005_store_attributed_customer_ledger.sql",
      "0006_security_audit_chain.sql",
      "0007_auth_password_hash_iterations.sql",
      "0008_customer_store_accounts.sql",
      "0009_sync_mutation_store_scope.sql",
    ]) await writeFile(join(directory, name), "-- fixture");
    const names = await readExpectedMigrationNames(directory);
    assert.equal(names.length, 9);
    assert.deepEqual(names.map(name => Number(name.slice(0, 4))), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects missing, extra, non-contiguous, or non-SQL migration entries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "faneva-migrations-invalid-"));
  try {
    for (const name of ["0001_auth.sql", "0002_business.sql", "0003_sync.sql", "0005_extra.sql", "0006_unexpected.sql"])
      await writeFile(join(directory, name), "-- fixture");
    await assert.rejects(readExpectedMigrationNames(directory), /exactly eight|contiguous versions/);
    await rm(join(directory, "0006_unexpected.sql"));
    await writeFile(join(directory, "README.md"), "unexpected");
    await assert.rejects(readExpectedMigrationNames(directory), /only SQL migration files/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("requires D1 applied migration history to exactly match checked-out SQL files", () => {
  const expected = ["0001_auth.sql", "0002_business.sql", "0003_sync.sql", "0004_auth_recovery.sql", "0005_financial_controls.sql", "0006_security_audit_chain.sql", "0007_auth_password_hash_iterations.sql", "0008_customer_store_accounts.sql"];
  assert.deepEqual(verifyAppliedMigrationNames(expected, expected.map(name => ({ name }))), expected);
  assert.throws(() => verifyAppliedMigrationNames(expected, expected.slice(0, 4).map(name => ({ name }))),
    /does not exactly match/);
  assert.throws(() => verifyAppliedMigrationNames(expected, [...expected, { name: "0006_unexpected.sql" }]),
    /does not exactly match/);
});

test("accepts only a contiguous applied migration prefix for safe forward migration", () => {
  const expected = ["0001_auth.sql", "0002_business.sql", "0003_sync.sql", "0004_auth_recovery.sql"];
  assert.deepEqual(verifyAppliedMigrationPrefix(expected, expected.slice(0, 3).map(name => ({ name }))),
    expected.slice(0, 3));
  assert.deepEqual(verifyAppliedMigrationPrefix(expected, expected.map(name => ({ name }))),
    expected);
  assert.throws(() => verifyAppliedMigrationPrefix(expected,
    [{ name: expected[0] }, { name: expected[2] }]), /contiguous prefix/);
  assert.throws(() => verifyAppliedMigrationPrefix(expected,
    [...expected.map(name => ({ name })), { name: "0005_unreviewed.sql" }]), /newer than the reviewed runner/);
});

test("quarantines multiple expired unused owner bootstraps and is idempotent after locking", () => {
  const now = 2_000_000_000;
  const stale = {
    bootstrap_id: "expired-bootstrap-a",
    status: "ISSUED",
    issued_at: now - 3600,
    expires_at: now - 1800,
    failed_attempts: 0,
    max_attempts: 5,
    consumed_at: null,
    consumed_by_principal_id: null,
  };
  const locked = { ...stale, bootstrap_id: "expired-bootstrap-b", status: "LOCKED" };
  assert.deepEqual(classifyExpiredBootstrapRows([], now), []);
  assert.deepEqual(classifyExpiredBootstrapRows([stale], now), [
    { bootstrapId: "expired-bootstrap-a", disposition: "LOCK_REQUIRED" },
  ]);
  assert.deepEqual(classifyExpiredBootstrapRows([stale, locked], now), [
    { bootstrapId: "expired-bootstrap-a", disposition: "LOCK_REQUIRED" },
    { bootstrapId: "expired-bootstrap-b", disposition: "ALREADY_LOCKED" },
  ]);
  assert.deepEqual(classifyExpiredBootstrapRows([
    { ...stale, status: "LOCKED" }, locked,
  ], now).map(row => row.disposition), ["ALREADY_LOCKED", "ALREADY_LOCKED"]);
  for (const invalid of [
    { ...stale, expires_at: now + 10 },
    { ...stale, failed_attempts: 1 },
    { ...stale, max_attempts: 4 },
    { ...stale, consumed_at: now - 2000 },
    { ...stale, status: "CONSUMED" },
  ]) assert.throws(() => classifyExpiredBootstrapRows([invalid], now));
  assert.throws(() => classifyExpiredBootstrapRows([stale, stale], now), /Duplicate owner bootstrap identifier/);
  assert.throws(() => classifyExpiredBootstrapRows([stale, { ...locked, failed_attempts: 1 }], now));
});

const valid = {
  environment: "staging",
  databaseName: "faneva-v2-disposable-qa-20261121",
  databaseId: "123e4567-e89b-42d3-a456-426614174000",
  confirmDatabaseName: "faneva-v2-disposable-qa-20261121",
  confirmDatabaseId: "123e4567-e89b-42d3-a456-426614174000",
  allowLiveWrites: "YES",
};

test("accepts only an explicitly confirmed disposable STAGING D1 target", () => {
  assert.deepEqual(validateInputs(valid), {
    environment: "staging",
    databaseName: valid.databaseName,
    databaseId: valid.databaseId,
  });
});

test("rejects the main STAGING database name", () => {
  assert.throws(() => validateInputs({
    ...valid,
    databaseName: "faneva-v2-staging-db",
    confirmDatabaseName: "faneva-v2-staging-db",
  }), /DISPOSABLE_STAGING_TARGET_REJECTED/);
});

test("rejects mismatched UUID confirmation and missing live-write confirmation", () => {
  assert.throws(() => validateInputs({ ...valid, confirmDatabaseId: "123e4567-e89b-42d3-a456-426614174001" }),
    /DISPOSABLE_STAGING_TARGET_REJECTED/);
  assert.throws(() => validateInputs({ ...valid, allowLiveWrites: "NO" }),
    /DISPOSABLE_STAGING_TARGET_REJECTED/);
});

test("rewrites only the isolated preview name and disposable D1 binding", () => {
  const source = [
    'name = "faneva-v2-staging-device-auth"',
    'main = "src/index.ts"',
    'compatibility_date = "2026-11-18"',
    "",
    "[vars]",
    'FANEVA_ENVIRONMENT = "staging"',
    "",
    "[[d1_databases]]",
    'binding = "DB"',
    'database_name = "faneva-v2-staging-db"',
    'database_id = "REPLACE_WITH_VERIFIED_STAGING_DATABASE_ID"',
    'migrations_dir = "migrations"',
    "",
  ].join("\n");
  const output = makeTemporaryWranglerConfig(source, valid.databaseName, valid.databaseId,
    "12345678-1234-4234-8234-123456789abc");
  assert.match(output, /name = "faneva-v2-disposable-preview-12345678-123"/);
  assert.match(output, /database_name = "faneva-v2-disposable-qa-20261121"/);
  assert.match(output, /database_id = "123e4567-e89b-42d3-a456-426614174000"/);
  assert.match(output, /remote = true/);
  assert.equal((output.match(/^remote = true$/gm) ?? []).length, 1);
  assert.match(output, /FANEVA_ENVIRONMENT = "staging"/);
  assert.doesNotMatch(output, /faneva-v2-staging-db/);
});

test("pins authenticated roundtrip preview to the existing Worker-scoped resource", () => {
  const source = [
    'name = "faneva-v2-staging-api"',
    'main = "src/index.ts"',
    'compatibility_date = "2026-11-18"',
    "",
    "[[d1_databases]]",
    'binding = "DB"',
    'database_name = "faneva-v2-staging-db"',
    'database_id = "REPLACE_WITH_VERIFIED_STAGING_DATABASE_ID"',
    'migrations_dir = "migrations"',
    "",
  ].join("\n");
  const output = makeTemporaryWranglerConfig(
    source, valid.databaseName, valid.databaseId,
    "12345678-1234-4234-8234-123456789abc", "faneva-v2-staging-api",
  );
  assert.match(output, /^name = "faneva-v2-staging-api"$/m);
  assert.match(output, /database_name = "faneva-v2-disposable-qa-20261121"/);
  assert.match(output, /database_id = "123e4567-e89b-42d3-a456-426614174000"/);
  assert.equal((output.match(/^remote = true$/gm) ?? []).length, 1);
  assert.doesNotMatch(output, /faneva-v2-disposable-preview-/);
  assert.throws(() => makeTemporaryWranglerConfig(
    source, valid.databaseName, valid.databaseId,
    "12345678-1234-4234-8234-123456789abc", "faneva-v2-unapproved-worker",
  ), /Worker-scoped preview must target the existing approved staging Worker/);
});

test("passes the pinned existing Worker name into authenticated preview config", async () => {
  const source = await readFile(new URL("./disposable-staging-d1-live-runner.mjs", import.meta.url), "utf8");
  assert.match(source, /identity\.databaseId,\s*runId,\s*PREVIEW_WORKER_NAME/);
});

test("refuses unexpected Wrangler D1 binding layouts", () => {
  assert.throws(() => makeTemporaryWranglerConfig('name = "worker"\n', valid.databaseName,
    valid.databaseId, "12345678-1234-4234-8234-123456789abc"), /Unexpected Wrangler D1 binding layout/);
});


test("accepts the documented HTTP 201 owner-bootstrap success response", () => {
  assert.deepEqual(checkResult({ status: 201, payload: { principal: { role: "ADMIN" } } }, 201, "owner bootstrap"),
    { principal: { role: "ADMIN" } });
});

test("fails with response details when an endpoint returns an unexpected status", () => {
  assert.throws(() => checkResult({ status: 401, payload: { error: "DEVICE_NOT_ACTIVE" } }, 201, "owner bootstrap"),
    /owner bootstrap: unexpected HTTP status/);
});

test("builds a valid active A1 customer store-account fixture with MGA integer credit limit", () => {
  const customerId = "123e4567-e89b-42d3-a456-426614174000";
  const fixture = buildCustomerStoreAccountFixture(customerId, 2_000_000_000, 10000);
  assert.equal(fixture.sql,
    "INSERT INTO business_customer_store_accounts(customer_id,store_id,credit_limit_mga,status,version,created_at,updated_at) VALUES(?,'A1',?,'ACTIVE',1,?,?)");
  assert.deepEqual(fixture.params, [customerId, 10000, 2_000_000_000, 2_000_000_000]);
  assert.throws(() => buildCustomerStoreAccountFixture("not-a-uuid", 2_000_000_000), /UUID customer ID/);
  assert.throws(() => buildCustomerStoreAccountFixture(customerId, 0), /timestamp is invalid/);
  assert.throws(() => buildCustomerStoreAccountFixture(customerId, 2_000_000_000, -1), /non-negative MGA integer/);
});

test("does not run fixture cleanup when preflight rejects a non-empty disposable D1", () => {
  assert.equal(shouldVerifyDisposableD1AfterFixture({ migrationsApplied: true, fixtureStarted: false }), false);
  assert.equal(shouldVerifyDisposableD1AfterFixture({ migrationsApplied: false, fixtureStarted: false }), false);
});

test("allows manifest-scoped cleanup only after fixture setup has started", () => {
  assert.equal(shouldVerifyDisposableD1AfterFixture({ migrationsApplied: true, fixtureStarted: true }), true);
  assert.equal(shouldVerifyDisposableD1AfterFixture({ migrationsApplied: false, fixtureStarted: true }), false);
});

const cleanupManifest = () => createFixtureManifest(
  "123e4567-e89b-42d3-a456-426614174000",
  { deviceId: `dev_${"a".repeat(64)}`, requestNonceCount: 1 },
);

test("cleanup adapter submits a parameterized DELETE statement, never a SELECT replacement", async () => {
  const manifest = await cleanupManifest();
  const calls = [];
  const adapter = createRestCleanupAdapter("account-id", "database-id", manifest,
    async (...args) => { calls.push(args); return { meta: { changes: 1 }, results: [{ count: 0 }] }; });
  const step = buildCleanupPlan(manifest)[0];
  await adapter.deleteRows(step);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "account-id");
  assert.equal(calls[0][1], "database-id");
  assert.equal(calls[0][2], "DELETE FROM sync_events WHERE entity_id IN (?,?,?,?,?)");
  assert.deepEqual(calls[0][3], step.values);
  assert.doesNotMatch(calls[0][2], /^SELECT/i);
});

test("cleanup adapter performs read-back with SELECT and returns the residual count", async () => {
  const manifest = await cleanupManifest();
  const calls = [];
  const adapter = createRestCleanupAdapter("account-id", "database-id", manifest,
    async (...args) => { calls.push(args); return { results: [{ count: 0 }] }; });
  const step = buildCleanupPlan(manifest)[0];
  assert.equal(await adapter.countRows(step), 0);
  assert.ok(calls[0][2].startsWith("SELECT COUNT(*) AS count FROM sync_events WHERE entity_id IN "));
  assert.deepEqual(calls[0][3], step.values);
});

test("cleanup adapter rejects identifiers outside the fixture manifest before querying", async () => {
  const manifest = await cleanupManifest();
  let queryCount = 0;
  const adapter = createRestCleanupAdapter("account-id", "database-id", manifest,
    async () => { queryCount += 1; return { meta: { changes: 0 }, results: [{ count: 0 }] }; });
  await assert.rejects(
    adapter.deleteRows({ table: "auth_principals; DROP TABLE auth_principals", column: "principal_id", values: ["x"] }),
    /non-manifest table, column, or fixture identifier/,
  );
  assert.equal(queryCount, 0);
});

test("cleanup adapter rejects unrelated IDs for an allowed manifest table and column before querying", async () => {
  const manifest = await cleanupManifest();
  let queryCount = 0;
  const adapter = createRestCleanupAdapter("account-id", "database-id", manifest,
    async () => { queryCount += 1; return { meta: { changes: 0 }, results: [{ count: 0 }] }; });
  const allowedStep = buildCleanupPlan(manifest).find(step =>
    step.table === "business_products" && step.column === "product_id");
  assert.ok(allowedStep);
  await assert.rejects(
    adapter.deleteRows({ ...allowedStep, values: ["unrelated-product-id"] }),
    /non-manifest table, column, or fixture identifier/,
  );
  assert.equal(queryCount, 0);
});

test("cleanup verification fails if a manifest-scoped DELETE fails", async () => {
  const manifest = await cleanupManifest();
  const adapter = { async deleteRows() { throw new Error("simulated offline delete failure"); }, async countRows() { return 0; } };
  await assert.rejects(cleanupAndVerify(adapter, manifest), /FIXTURE_CLEANUP_UNVERIFIED/);
});

test("accepts a truly empty pre-migration D1 schema", () => {
  assert.equal(verifyEmptyPreMigrationSchema([]), true);
});

test("rejects every pre-existing user schema object before migrations", () => {
  for (const object of [
    { type: "table", name: "owner_bootstrap" },
    { type: "table", name: "d1_migrations" },
    { type: "view", name: "unexpected_view" },
    { type: "index", name: "unexpected_index" },
    { type: "trigger", name: "unexpected_trigger" },
  ]) {
    assert.throws(() => verifyEmptyPreMigrationSchema([object]),
      /no pre-existing user schema objects before migrations/);
  }
});

test("fails closed when sqlite_master preflight is malformed", () => {
  assert.throws(() => verifyEmptyPreMigrationSchema(null), /preflight result is not an array/);
});

test("derives exact schema manifests for a verified applied migration prefix", async () => {
  const directory = await mkdtemp(join(tmpdir(), "faneva-schema-manifest-"));
  try {
    await writeFile(join(directory, "0001_schema.sql"), [
      "CREATE TABLE IF NOT EXISTS alpha (id TEXT PRIMARY KEY);",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_alpha_id ON alpha(id);",
      "CREATE VIEW IF NOT EXISTS alpha_view AS SELECT id FROM alpha;",
      "CREATE TRIGGER IF NOT EXISTS alpha_trigger AFTER INSERT ON alpha BEGIN SELECT 1; END;",
    ].join("\n"));
    await writeFile(join(directory, "0002_later.sql"), "CREATE TABLE IF NOT EXISTS beta (id TEXT PRIMARY KEY);");
    const objects = await readExpectedSchemaObjects(directory, ["0001_schema.sql"]);
    assert.deepEqual(objects, [
      { type: "index", name: "idx_alpha_id" },
      { type: "table", name: "alpha" },
      { type: "table", name: "d1_migrations" },
      { type: "trigger", name: "alpha_trigger" },
      { type: "view", name: "alpha_view" },
    ]);
    assert.ok(!objects.some(object => object.name === "beta"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("accepts only an exact already-migrated schema and exact migration history", () => {
  const expectedNames = ["0001_auth.sql", "0002_business.sql"];
  const expectedSchema = [
    { type: "table", name: "d1_migrations" },
    { type: "table", name: "auth_principals" },
  ];
  const actual = [
    ...expectedSchema,
    { type: "table", name: "_cf_KV" },
  ];
  assert.equal(verifyExistingMigratedSchema(actual, expectedNames,
    expectedNames.map(name => ({ name })), expectedSchema).schemaObjects, 2);
  assert.throws(() => verifyExistingMigratedSchema(
    [...actual, { type: "table", name: "unexpected" }], expectedNames,
    expectedNames.map(name => ({ name })), expectedSchema),
    /does not exactly match/);
  assert.throws(() => verifyExistingMigratedSchema(actual, expectedNames,
    expectedNames.slice(0, 1).map(name => ({ name })),
    [{ type: "table", name: "d1_migrations" }]),
    /does not exactly match/);
  assert.throws(() => verifyExistingMigratedSchema(actual, expectedNames,
    [{ name: expectedNames[0] }, { name: "0003_unreviewed.sql" }],
    expectedSchema), /contiguous prefix/);
});


test("accepts only the pinned isolated V2 Cloudflare account without Account:Read", () => {
  const accountId = "b348dbb1c44604771fe12727de99b560";
  assert.equal(assertPinnedCloudflareAccountId(accountId), accountId);
  assert.throws(() => assertPinnedCloudflareAccountId("00000000000000000000000000000000"),
    /does not match the approved isolated V2 account/);
});

test("redacts quoted JSON and single-quoted credential values from Wrangler preview diagnostics", () => {
  const output = redactWranglerPreviewOutput(
    String.raw`{"password":"p@ss-value","api_token":"api-secret","access-token":"access-secret","bootstrap_code":"bootstrap-secret","secret":"line\"break"} 'password':'single-secret' password:"bare-quoted-secret"`,
  );
  assert.doesNotMatch(output, /p@ss-value|api-secret|access-secret|bootstrap-secret|line|single-secret|bare-quoted-secret/);
  assert.match(output, /"password":"\[REDACTED\]"/);
  assert.match(output, /"api_token":"\[REDACTED\]"/);
  assert.match(output, /"access-token":"\[REDACTED\]"/);
  assert.match(output, /"bootstrap_code":"\[REDACTED\]"/);
  assert.match(output, /'password':'\[REDACTED\]'/);
  assert.match(output, /password:"\[REDACTED\]"/);
});

test("redacts credentials and protected values from Wrangler preview diagnostics", () => {
  const output = redactWranglerPreviewOutput(
    'Bearer abc123 api_token=token-value password:pass-value account=b348dbb1c44604771fe12727de99b560',
    ["token-value", "b348dbb1c44604771fe12727de99b560"],
  );
  assert.doesNotMatch(output, /abc123|token-value|pass-value|b348dbb1c44604771fe12727de99b560/);
  assert.match(output, /Bearer \[REDACTED\]/);
  assert.match(output, /api_token=\[REDACTED\]/);
  assert.match(output, /password:\[REDACTED\]/);
});


test("uses a combined D1 and selected-Worker token only for Wrangler remote preview", () => {
  const d1Token = "d1-only-token";
  const previewToken = "d1-plus-selected-worker-token";
  const workerToken = "legacy-workers-edit-token";
  const env = createWranglerLocalPreviewEnv({
    CLOUDFLARE_API_TOKEN: d1Token,
    CLOUDFLARE_REMOTE_PREVIEW_TOKEN: previewToken,
    CLOUDFLARE_WORKER_DEPLOY_TOKEN: workerToken,
    CLOUDFLARE_ACCOUNT_ID: "account-id",
    INPUT_ENVIRONMENT: "staging",
  });
  assert.equal(env.CLOUDFLARE_API_TOKEN, previewToken);
  assert.equal(env.CLOUDFLARE_REMOTE_PREVIEW_TOKEN, undefined);
  assert.equal(env.CLOUDFLARE_WORKER_DEPLOY_TOKEN, undefined);
  assert.equal(env.CLOUDFLARE_ACCOUNT_ID, "account-id");
  assert.throws(() => createWranglerLocalPreviewEnv({
    CLOUDFLARE_API_TOKEN: d1Token,
  }), /Remote preview token is required/);
  assert.throws(() => createWranglerLocalPreviewEnv({
    CLOUDFLARE_REMOTE_PREVIEW_TOKEN: previewToken,
  }), /D1 API token is required/);
  assert.throws(() => createWranglerLocalPreviewEnv({}), /D1 API token is required/);
});


test("starts and health-checks the local preview before inserting the disposable bootstrap fixture", async () => {
  const source = await readFile(new URL("./disposable-staging-d1-live-runner.mjs", import.meta.url), "utf8");
  const previewHealth = source.indexOf('console.log("DISPOSABLE_D1_REMOTE_PREVIEW_HEALTH=PASS")');
  const fixtureInsert = source.indexOf('INSERT INTO owner_bootstrap (bootstrap_id,code_sha256_hex,status,issued_at,expires_at,failed_attempts,max_attempts)');
  const fixtureStarted = source.indexOf("fixtureStarted = true;", previewHealth);
  assert.ok(previewHealth >= 0, "Local preview health confirmation must exist");
  assert.ok(fixtureInsert > previewHealth, "Bootstrap fixture INSERT must occur only after preview health succeeds");
  assert.ok(fixtureStarted > previewHealth && fixtureStarted < fixtureInsert,
    "Fixture tracking must start only after preview health and immediately before the fixture INSERT");
});
