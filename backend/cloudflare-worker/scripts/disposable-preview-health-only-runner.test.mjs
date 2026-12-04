import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { validatePreviewOnlyInputs } from "./disposable-preview-health-only-runner.mjs";
import { makeTemporaryWranglerConfig } from "./disposable-staging-d1-live-runner.mjs";

const valid = {
  environment: "staging",
  databaseName: "faneva-v2-disposable-46154399479-1",
  databaseId: "6ea4e62c-d611-4217-a198-bb88d276b1e9",
  confirmDatabaseName: "faneva-v2-disposable-46154399479-1",
  confirmDatabaseId: "6ea4e62c-d611-4217-a198-bb88d276b1e9",
};

test("accepts only the exact approved disposable D1 identity", () => {
  assert.deepEqual(validatePreviewOnlyInputs(valid), {
    environment: "staging", databaseName: valid.databaseName, databaseId: valid.databaseId,
  });
});

test("rejects main staging, other disposable databases, and mismatched confirmations", () => {
  for (const input of [
    { ...valid, databaseName: "faneva-v2-staging-db", confirmDatabaseName: "faneva-v2-staging-db" },
    { ...valid, databaseId: "db0a27e3-898c-4116-8730-7bd1da0a1a10", confirmDatabaseId: "db0a27e3-898c-4116-8730-7bd1da0a1a10" },
    { ...valid, databaseName: "faneva-v2-disposable-other" },
    { ...valid, confirmDatabaseId: "00000000-0000-4000-8000-000000000000" },
    { ...valid, environment: "production" },
  ]) assert.throws(() => validatePreviewOnlyInputs(input));
});

test("uses the existing Worker name covered by the per-Worker preview token", () => {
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
  ].join("\n");
  const config = makeTemporaryWranglerConfig(source, valid.databaseName, valid.databaseId,
    "12345678-1234-4234-8234-123456789abc", "faneva-v2-staging-api");
  assert.match(config, /^name = "faneva-v2-staging-api"$/m);
  assert.match(config, /database_name = "faneva-v2-disposable-46154399479-1"/);
  assert.match(config, /database_id = "6ea4e62c-d611-4217-a198-bb88d276b1e9"/);
  assert.match(config, /^remote = true$/m);
  assert.throws(() => makeTemporaryWranglerConfig(source, valid.databaseName, valid.databaseId,
    "12345678-1234-4234-8234-123456789abc", "unapproved-worker"), /existing approved staging Worker/);
});

test("health-only runner contains no D1 query, migration, or fixture-write path", async () => {
  const source = await readFile(new URL("./disposable-preview-health-only-runner.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /d1Query|applyMigrations|INSERT INTO|UPDATE\s+owner_bootstrap|DELETE FROM/i);
  assert.match(source, /method:\s*"GET"/);
  assert.match(source, /PREVIEW_ONLY_D1_WRITES=NONE/);
  assert.match(source, /PREVIEW_ONLY_MIGRATIONS=NONE/);
  assert.match(source, /waitForHealth\(child\)/);
  assert.match(source, /PREVIEW_WORKER_NAME = "faneva-v2-staging-api"/);
  assert.match(source, /target\\.databaseName, target\\.databaseId, runId, PREVIEW_WORKER_NAME/);
});

test("workflow exposes preview-health-only without live-write or admin-bootstrap approval", async () => {
  const source = await readFile(new URL("../../../.github/workflows/disposable-preview-health-only.yml", import.meta.url), "utf8");
  assert.match(source, /preview.health.only/i);
  assert.doesNotMatch(source, /allow_live_writes|allow_disposable_admin_bootstrap/i);
  assert.match(source, /disposable-preview-health-only-runner\.mjs/);
});
