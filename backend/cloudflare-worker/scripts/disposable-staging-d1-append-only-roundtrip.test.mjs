import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyAppendOnlyBaseline, buildExpiredBootstrapLockQuery, makeTemporaryWranglerConfig, decideAdminQuarantine, readExpectedMigrationNames } from "./disposable-staging-d1-append-only-roundtrip.mjs";


test("append-only runner accepts the exact reviewed migration set through 0010", async () => {
  const directory = await mkdtemp(join(tmpdir(), "faneva-append-migrations-"));
  try {
    const expected = [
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
    for (const name of expected) await writeFile(join(directory, name), "-- fixture");
    assert.deepEqual(await readExpectedMigrationNames(directory), expected);
    await rm(join(directory, "0010_admin_device_recovery.sql"));
    await assert.rejects(readExpectedMigrationNames(directory), /exactly ten/);
    await writeFile(join(directory, "0010_admin_device_recovery.sql"), "-- fixture");
    await writeFile(join(directory, "0011_unreviewed.sql"), "-- must be rejected");
    await assert.rejects(readExpectedMigrationNames(directory), /exactly ten/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const nowSeconds = 200;
const base = {
  tableCounts: { auth_principals: 1, auth_sessions: 2, device_registry: 1, business_sales: 0 },
  bootstrapRows: [
    { status: "LOCKED", expires_at: 100, failed_attempts: 0, max_attempts: 5, consumed_at: null },
    { status: "CONSUMED", expires_at: 110, failed_attempts: 0, max_attempts: 5, consumed_at: 90 },
  ],
  events: [],
  heads: [{ last_event_hash: "0".repeat(64), last_sequence: 0 }],
  foreignKeyViolations: [],
  nowSeconds,
};

test("append-only preflight accepts preserved rows and quarantined expired bootstraps", () => {
  const result = verifyAppendOnlyBaseline(base);
  assert.equal(result.existingBootstrapRows, 2);
  assert.equal(result.foreignKeyViolations, 0);
});

test("append-only preflight accepts an expired unused ISSUED bootstrap without modifying it", () => {
  const value = structuredClone(base);
  value.bootstrapRows[0] = {
    status: "ISSUED",
    issued_at: -1800,
    expires_at: 0,
    failed_attempts: 0,
    max_attempts: 5,
    consumed_at: null,
    consumed_by_principal_id: null,
  };
  const result = verifyAppendOnlyBaseline(value);
  assert.equal(result.existingBootstrapRows, 2);
});

test("append-only preflight refuses an unexpired ISSUED bootstrap", () => {
  const value = structuredClone(base);
  value.bootstrapRows[0] = {
    status: "ISSUED",
    issued_at: 100,
    expires_at: 1900,
    failed_attempts: 0,
    max_attempts: 5,
    consumed_at: null,
    consumed_by_principal_id: null,
  };
  assert.throws(() => verifyAppendOnlyBaseline(value), /not expired/);
});

test("append-only preflight refuses malformed or consumed ISSUED bootstrap rows", () => {
  const value = structuredClone(base);
  value.bootstrapRows[0] = {
    status: "ISSUED",
    issued_at: -1800,
    expires_at: 1,
    failed_attempts: 0,
    max_attempts: 5,
    consumed_at: null,
    consumed_by_principal_id: null,
  };
  assert.throws(() => verifyAppendOnlyBaseline(value), /lifetime is invalid/);
  value.bootstrapRows[0].expires_at = 0;
  value.bootstrapRows[0].consumed_by_principal_id = "unexpected";
  assert.throws(() => verifyAppendOnlyBaseline(value), /consuming principal/);
});

test("append-only preflight refuses unexpired historical bootstrap", () => {
  const value = structuredClone(base);
  value.bootstrapRows[0].expires_at = nowSeconds + 1;
  assert.throws(() => verifyAppendOnlyBaseline(value), /not expired/);
});

test("append-only preflight refuses foreign-key violations", () => {
  const value = structuredClone(base);
  value.foreignKeyViolations = [{ table: "auth_sessions" }];
  assert.throws(() => verifyAppendOnlyBaseline(value), /foreign-key violations/);
});

test("append-only preflight refuses a broken security audit chain", () => {
  const value = structuredClone(base);
  value.heads[0].last_sequence = 1;
  assert.throws(() => verifyAppendOnlyBaseline(value), /sequence does not match/);
});

test("expired bootstrap quarantine is narrowly scoped and timestamp-bound", () => {
  const query = buildExpiredBootstrapLockQuery(5000);
  assert.deepEqual(query.params, [5000]);
  assert.match(query.sql, /^UPDATE owner_bootstrap SET status='LOCKED'/);
  assert.match(query.sql, /status='ISSUED'/);
  assert.match(query.sql, /expires_at<=\?/);
  assert.match(query.sql, /expires_at=issued_at\+1800/);
  assert.match(query.sql, /failed_attempts=0/);
  assert.match(query.sql, /max_attempts=5/);
  assert.match(query.sql, /consumed_at IS NULL/);
  assert.match(query.sql, /consumed_by_principal_id IS NULL/);
  assert.throws(() => buildExpiredBootstrapLockQuery(0), /timestamp is invalid/);
});

test("runner cleanup is fixture-scoped, allowlisted, parameterized, and retains immutable audit anchors", async () => {
  const source = await readFile(new URL("./disposable-staging-d1-append-only-roundtrip.mjs", import.meta.url), "utf8");
  assert.match(source, /DELETE FROM \${step\.table} WHERE \${step\.column} IN/);
  assert.match(source, /CLEANUP_COLUMNS/);
  assert.match(source, /assertCleanupStep\(step\)/);
  assert.match(source, /verifyCleanupAnchorsAndIntegrity/);
  assert.match(source, /security_audit_events ORDER BY sequence/);
  assert.doesNotMatch(source, /DELETE FROM security_audit_events/i);
  assert.doesNotMatch(source, /DELETE FROM auth_principals/i);
  assert.doesNotMatch(source, /DELETE FROM owner_bootstrap/i);
  assert.doesNotMatch(source, /DELETE FROM device_registry/i);
  const updates = source.match(/UPDATE\s+owner_bootstrap/gi) ?? [];
  assert.equal(updates.length, 1);
  assert.match(source, /expires_at<=\?/);
  assert.match(source, /consumed_by_principal_id IS NULL/);
  assert.doesNotMatch(source, /d1\s+migrations\s+apply/i);
  assert.doesNotMatch(source, /applyMigrations\s*\(/);
});


test("preview failure classifier exposes only safe error categories", async () => {
  const { classifyWranglerPreviewFailure } = await import("./disposable-staging-d1-append-only-roundtrip.mjs");
  const result = classifyWranglerPreviewFailure(
    "D1_ERROR: no such column: private_column\npassword=super-secret",
    ["super-secret"],
  );
  assert.deepEqual(result, {
    failureClass: "SQLITE_NO_SUCH_COLUMN",
    exceptionType: "D1_ERROR",
  });
  assert.equal(JSON.stringify(result).includes("super-secret"), false);
});

test("preview failure classifier does not guess when no runtime exception was captured", async () => {
  const { classifyWranglerPreviewFailure } = await import("./disposable-staging-d1-append-only-roundtrip.mjs");
  assert.deepEqual(classifyWranglerPreviewFailure("wrangler ready"), {
    failureClass: "NO_WORKER_EXCEPTION_CAPTURED",
    exceptionType: "NOT_CAPTURED",
  });
});

test("temporary Wrangler config pins the disposable DB and isolated preview entrypoint", async () => {
  const original = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");
  const config = makeTemporaryWranglerConfig(
    original,
    "faneva-v2-disposable-46154399479-1",
    "6ea4e62c-d611-4217-a198-bb88d276b1e9",
    "12345678-1234-4123-8123-123456789abc",
    "faneva-v2-staging-api",
    "scripts/disposable-staging-roundtrip-preview-worker.ts",
    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  );
  assert.match(config, /^main = "scripts\/disposable-staging-roundtrip-preview-worker\.ts"$/m);
  assert.match(config, /database_name = "faneva-v2-disposable-46154399479-1"/);
  assert.match(config, /database_id = "6ea4e62c-d611-4217-a198-bb88d276b1e9"/);
  assert.match(config, /^FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"$/m);
  assert.throws(() => makeTemporaryWranglerConfig(
    original, "faneva-v2-disposable-46154399479-1",
    "6ea4e62c-d611-4217-a198-bb88d276b1e9",
    "12345678-1234-4123-8123-123456789abc",
    "faneva-v2-staging-api", "scripts/disposable-staging-roundtrip-preview-worker.ts", "invalid-token",
  ), /fresh 32-byte disposable quarantine token/);
  assert.doesNotMatch(config, /faneva-v2-staging-db|db0a27e3-898c-4116-8730-7bd1da0a1a10/);
  assert.throws(() => makeTemporaryWranglerConfig(
    original, "faneva-v2-disposable-46154399479-1",
    "6ea4e62c-d611-4217-a198-bb88d276b1e9",
    "12345678-1234-4123-8123-123456789abc",
    "faneva-v2-staging-api", "src/unapproved.ts", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  ), /Unapproved Wrangler preview entrypoint/);
});

test("ADMIN quarantine exists only in the isolated preview wrapper and is append-only", async () => {
  const wrapper = await readFile(new URL("./disposable-staging-roundtrip-preview-worker.ts", import.meta.url), "utf8");
  assert.match(wrapper, /faneva-v2-disposable-47779880941-1/);
  assert.match(wrapper, /60017657-0fd2-43c7-89d4-cad3be6ebaec/);
  assert.match(wrapper, /FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN/);
  assert.match(wrapper, /env\.DB\.batch\(/);
  assert.match(wrapper, /UPDATE auth_principals SET status='DISABLED'/);
  assert.match(wrapper, /UPDATE auth_sessions SET revoked_at=/);
  assert.match(wrapper, /ADMIN_TEST_PRINCIPAL_DISABLED/);
  assert.match(wrapper, /targetPrincipalHasNoActiveSessions: true/);
  assert.match(wrapper, /targetDeviceStatus: "REVOKED", targetPrincipalId: input\.principalId, targetPrincipalHasNoActiveSessions: true/);
  assert.match(wrapper, /DELETE FROM auth_store_grants WHERE principal_id=\?1/);
  assert.doesNotMatch(wrapper, /DELETE\s+FROM\s+(auth_principals|device_registry|security_audit_events)/i);
  assert.doesNotMatch(wrapper, /d1\s+migrations\s+apply/i);
  assert.doesNotMatch(wrapper, /DROP\s+(TABLE|INDEX)/i);
  const runner = await readFile(new URL("./disposable-staging-d1-append-only-roundtrip.mjs", import.meta.url), "utf8");
  assert.match(runner, /__internal\/disposable\/admin-quarantine/);
  assert.match(runner, /FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN/);
  assert.match(wrapper, /__internal\/disposable\/gerant-fixture/);
  assert.match(wrapper, /__internal\/disposable\/gerant-cleanup/);
  assert.match(wrapper, /DISPOSABLE_GERANT_FIXTURE_CREATED/);
  assert.match(wrapper, /DISPOSABLE_GERANT_FIXTURE_CLEANED/);
  assert.match(wrapper, /role !== "GERANT"/);
  assert.match(wrapper, /storeIds: \["A1"\]/);
  assert.doesNotMatch(runner, /\/v1\/auth\/bootstrap/);
  assert.match(runner, /GERANT_CROSS_STORE_TRANSFER_DENIED/);
  assert.match(runner, /GERANT_ADMIN_ONLY_DEBT_PAYMENT_DENIED/);
  assert.ok(runner.indexOf("GERANT fixture requires the verified recovered ACTIVE ADMIN") < runner.indexOf('if (quarantineDecision.action === "QUARANTINE")'),
    "The recovered ACTIVE ADMIN must be preserved before any quarantine branch");
  assert.ok(runner.indexOf("/__internal/disposable/gerant-cleanup") < runner.indexOf("cleanupDisposableFixtures(accountId, identity.databaseId, manifest)"),
    "GERANT access must be revoked before business fixture cleanup begins");
  assert.doesNotMatch(runner, /UPDATE\s+auth_principals/i);
  assert.doesNotMatch(runner, /UPDATE\s+auth_sessions/i);
});

test("already-disabled ADMIN is verified without a second quarantine", () => {
  const decision = decideAdminQuarantine({
    principals: [{ principal_id: "usr_0123456789abcdef0123456789abcdef", role: "ADMIN", status: "DISABLED" }],
    unrevokedSessionCount: 0,
    auditEvents: [{
      event_type: "ADMIN_TEST_PRINCIPAL_DISABLED",
      outcome: "SUCCESS",
      metadata_json: JSON.stringify({
        principalId: "usr_0123456789abcdef0123456789abcdef",
        reason: "DISPOSABLE_AUTHENTICATED_ROUNDTRIP_PREPARATION",
      }),
    }],
  });
  assert.deepEqual(decision, {
    action: "SKIP_ALREADY_QUARANTINED",
    principalId: "usr_0123456789abcdef0123456789abcdef",
  });
});

test("verified recovered ACTIVE ADMIN is preserved alongside audited disabled historical ADMINs", () => {
  const principals = [
    { principal_id: "usr_recovered_admin_000000000000000000000000", role: "ADMIN", status: "ACTIVE" },
    ...Array.from({ length: 10 }, (_, index) => ({
      principal_id: `usr_disabled_${String(index).padStart(2, "0")}_000000000000000000000000`,
      role: "ADMIN",
      status: "DISABLED",
    })),
  ];
  const auditEvents = principals.slice(1).map(principal => ({
    event_type: "ADMIN_TEST_PRINCIPAL_DISABLED",
    outcome: "SUCCESS",
    metadata_json: JSON.stringify({ principalId: principal.principal_id }),
  }));
  const recoveryEvents = [{
    event_type: "ADMIN_DEVICE_RECOVERY_COMPLETED",
    outcome: "SUCCESS",
    actor_principal_id: principals[0].principal_id,
    metadata_json: JSON.stringify({ targetStatus: "ACTIVE" }),
  }];
  assert.deepEqual(decideAdminQuarantine({
    principals,
    unrevokedSessionCount: 1,
    auditEvents,
    recoveryEvents,
  }), {
    action: "SKIP_PRESERVE_RECOVERED_ADMIN",
    principalId: principals[0].principal_id,
  });
});

test("historical ADMIN set with an ACTIVE principal but no recovery audit evidence is refused", () => {
  assert.throws(() => decideAdminQuarantine({
    principals: [
      { principal_id: "usr_active_000000000000000000000000000000", role: "ADMIN", status: "ACTIVE" },
      { principal_id: "usr_disabled_00000000000000000000000000000", role: "ADMIN", status: "DISABLED" },
    ],
    unrevokedSessionCount: 1,
    auditEvents: [{
      event_type: "ADMIN_TEST_PRINCIPAL_DISABLED",
      outcome: "SUCCESS",
      metadata_json: JSON.stringify({ principalId: "usr_disabled_00000000000000000000000000000" }),
    }],
    recoveryEvents: [],
  }), /lacks verified recovery evidence/);
});

test("active ADMIN is sent through the guarded quarantine path", () => {
  const decision = decideAdminQuarantine({
    principals: [{ principal_id: "usr_0123456789abcdef0123456789abcdef", role: "ADMIN", status: "ACTIVE" }],
    unrevokedSessionCount: 2,
    auditEvents: [],
  });
  assert.deepEqual(decision, {
    action: "QUARANTINE",
    principalId: "usr_0123456789abcdef0123456789abcdef",
  });
});

test("already-disabled ADMIN is refused if any session remains unrevoked", () => {
  assert.throws(() => decideAdminQuarantine({
    principals: [{ principal_id: "usr_0123456789abcdef0123456789abcdef", role: "ADMIN", status: "DISABLED" }],
    unrevokedSessionCount: 1,
    auditEvents: [{
      event_type: "ADMIN_TEST_PRINCIPAL_DISABLED",
      outcome: "SUCCESS",
      metadata_json: JSON.stringify({ principalId: "usr_0123456789abcdef0123456789abcdef" }),
    }],
  }), /unrevoked sessions/);
});

test("already-disabled ADMIN is refused without a matching successful quarantine audit event", () => {
  assert.throws(() => decideAdminQuarantine({
    principals: [{ principal_id: "usr_0123456789abcdef0123456789abcdef", role: "ADMIN", status: "DISABLED" }],
    unrevokedSessionCount: 0,
    auditEvents: [{
      event_type: "ADMIN_TEST_PRINCIPAL_DISABLED",
      outcome: "SUCCESS",
      metadata_json: JSON.stringify({ principalId: "usr_differentprincipal0123456789abcd" }),
    }],
  }), /no matching successful quarantine audit event/);
});

test("empty ADMIN baseline is a no-op only when there are no sessions or prior quarantine events", () => {
  assert.deepEqual(decideAdminQuarantine({
    principals: [],
    unrevokedSessionCount: 0,
    auditEvents: [],
  }), { action: "SKIP_NO_HISTORICAL_ADMIN" });
  assert.throws(() => decideAdminQuarantine({
    principals: [],
    unrevokedSessionCount: 1,
    auditEvents: [],
  }), /unrevoked ADMIN sessions/);
  assert.throws(() => decideAdminQuarantine({
    principals: [],
    unrevokedSessionCount: 0,
    auditEvents: [{ event_type: "ADMIN_TEST_PRINCIPAL_DISABLED", outcome: "SUCCESS", metadata_json: "{}" }],
  }), /prior ADMIN quarantine audit evidence/);
});

test("ADMIN quarantine decision refuses unexpected principal cardinality or status", () => {
  assert.throws(() => decideAdminQuarantine({
    principals: [{ principal_id: "usr_0123456789abcdef0123456789abcdef", role: "ADMIN", status: "PENDING" }],
    unrevokedSessionCount: 0,
    auditEvents: [],
  }), /must be ACTIVE or DISABLED/);
});

test("multiple disabled ADMIN principals require zero sessions and matching audit evidence for every principal", () => {
  const principals = [
    { principal_id: "usr_0123456789abcdef0123456789abcdef", role: "ADMIN", status: "DISABLED" },
    { principal_id: "usr_abcdef0123456789abcdef0123456789", role: "ADMIN", status: "DISABLED" },
  ];
  const auditEvents = principals.map(principal => ({
    event_type: "ADMIN_TEST_PRINCIPAL_DISABLED",
    outcome: "SUCCESS",
    metadata_json: JSON.stringify({ targetPrincipalId: principal.principal_id }),
  }));
  const decision = decideAdminQuarantine({ principals, unrevokedSessionCount: 0, auditEvents });
  assert.deepEqual(decision, {
    action: "SKIP_ALREADY_QUARANTINED",
    principalIds: principals.map(principal => principal.principal_id),
  });
});

test("multiple disabled ADMIN principals are refused if any audit evidence is missing", () => {
  const principals = [
    { principal_id: "usr_0123456789abcdef0123456789abcdef", role: "ADMIN", status: "DISABLED" },
    { principal_id: "usr_abcdef0123456789abcdef0123456789", role: "ADMIN", status: "DISABLED" },
  ];
  assert.throws(() => decideAdminQuarantine({
    principals,
    unrevokedSessionCount: 0,
    auditEvents: [{
      event_type: "ADMIN_TEST_PRINCIPAL_DISABLED",
      outcome: "SUCCESS",
      metadata_json: JSON.stringify({ principalId: principals[0].principal_id }),
    }],
  }), /no matching successful quarantine audit event/);
});

test("multiple ADMIN principals with an ACTIVE record are refused for manual review", () => {
  assert.throws(() => decideAdminQuarantine({
    principals: [
      { principal_id: "usr_0123456789abcdef0123456789abcdef", role: "ADMIN", status: "DISABLED" },
      { principal_id: "usr_abcdef0123456789abcdef0123456789", role: "ADMIN", status: "ACTIVE" },
    ],
    unrevokedSessionCount: 0,
    auditEvents: [],
  }), /manual review required/);
});

test("multiple disabled ADMIN principals are refused if any session remains unrevoked", () => {
  assert.throws(() => decideAdminQuarantine({
    principals: [
      { principal_id: "usr_0123456789abcdef0123456789abcdef", role: "ADMIN", status: "DISABLED" },
      { principal_id: "usr_abcdef0123456789abcdef0123456789", role: "ADMIN", status: "DISABLED" },
    ],
    unrevokedSessionCount: 1,
    auditEvents: [
      { event_type: "ADMIN_TEST_PRINCIPAL_DISABLED", outcome: "SUCCESS",
        metadata_json: JSON.stringify({ principalId: "usr_0123456789abcdef0123456789abcdef" }) },
      { event_type: "ADMIN_TEST_PRINCIPAL_DISABLED", outcome: "SUCCESS",
        metadata_json: JSON.stringify({ principalId: "usr_abcdef0123456789abcdef0123456789" }) },
    ],
  }), /unrevoked sessions/);
});

test("active ADMIN with zero unrevoked sessions remains eligible for guarded quarantine", async () => {
  const decision = decideAdminQuarantine({
    principals: [{ principal_id: "usr_0123456789abcdef0123456789abcdef", role: "ADMIN", status: "ACTIVE" }],
    unrevokedSessionCount: 0,
    auditEvents: [],
  });
  assert.deepEqual(decision, {
    action: "QUARANTINE",
    principalId: "usr_0123456789abcdef0123456789abcdef",
  });
  const runner = await readFile(new URL("./disposable-staging-d1-append-only-roundtrip.mjs", import.meta.url), "utf8");
  assert.match(runner, /LEFT JOIN device_registry d ON d\.device_id=s\.device_id/);
  assert.doesNotMatch(runner, /activeSessions\.results\.length >= 1/);
});
