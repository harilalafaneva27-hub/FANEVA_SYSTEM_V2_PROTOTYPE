import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { makeLocalHealthOnlyWranglerConfig } from "./disposable-preview-health-only-runner.mjs";

const source = [
  'name = "faneva-v2-staging-api"',
  'main = "src/index.ts"',
  'compatibility_date = "2026-11-18"',
  "",
  "[vars]",
  'FANEVA_ENVIRONMENT = "staging"',
  'FANEVA_STAGING_MAINTENANCE_MODE = "false"',
  "",
  "[[d1_databases]]",
  'binding = "DB"',
  'database_name = "faneva-v2-staging-db"',
  'database_id = "REPLACE_WITH_VERIFIED_STAGING_DATABASE_ID"',
  'migrations_dir = "migrations"',
].join("\n");

test("generates local-only config with an absolute source entrypoint and no D1 target", () => {
  const entrypoint = resolve("src/index.ts");
  const config = makeLocalHealthOnlyWranglerConfig(source, entrypoint);
  assert.ok(isAbsolute(entrypoint));
  assert.match(config, new RegExp(`^main = "${entrypoint.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}"$`, "m"));
  assert.match(config, /^name = "faneva-v2-local-health-only"$/m);
  assert.match(config, /^FANEVA_ENVIRONMENT = "staging"$/m);
  assert.doesNotMatch(config, /d1_databases|database_name|database_id|remote\\s*=|staging-db/i);
});

test("rejects an unexpected source Worker, non-absolute entrypoint, or missing D1 source block", () => {
  assert.throws(() => makeLocalHealthOnlyWranglerConfig(source.replace(
    'name = "faneva-v2-staging-api"', 'name = "unapproved-worker"')));
  assert.throws(() => makeLocalHealthOnlyWranglerConfig(source, "src/index.ts"));
  assert.throws(() => makeLocalHealthOnlyWranglerConfig(source.replace(
    "[[d1_databases]]", "[[unsafe_binding]]")));
});

test("runner has no Cloudflare API, D1 REST, remote preview token, or migration path", async () => {
  const runner = await readFile(new URL("./disposable-preview-health-only-runner.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(runner, /api\\.cloudflare\\.com|CLOUDFLARE_REMOTE_PREVIEW_TOKEN|CLOUDFLARE_D1_READ_TOKEN|d1\\s+migrations|applyMigrations/i);
  assert.match(runner, /--local/);
  assert.match(runner, /REMOTE_D1_BINDING=NONE/);
  assert.match(runner, /D1_WRITES=NONE/);
});

test("workflow is manually dispatched and uses no Cloudflare secrets or D1 inputs", async () => {
  const workflow = await readFile(new URL("../../../.github/workflows/disposable-preview-health-only.yml", import.meta.url), "utf8");
  assert.match(workflow, /workflow_dispatch/);
  assert.doesNotMatch(workflow, /CLOUDFLARE_|database_id:|database_name:|D1_READ_TOKEN|REMOTE_PREVIEW_TOKEN/i);
  assert.match(workflow, /--local|disposable-preview-health-only-runner/);
});
