import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const create = readFileSync(new URL("../../../.github/workflows/production-d1-create.yml", import.meta.url), "utf8");
const deploy = readFileSync(new URL("../../../.github/workflows/production-worker-deploy.yml", import.meta.url), "utf8");

test("Production D1 creation is isolated, manual and refuses existing database", () => {
  assert.match(create, /workflow_dispatch:/);
  assert.match(create, /CREATE_FANEVA_V2_PRODUCTION_D1/);
  assert.match(create, /refs\/heads\/prepare-production-worker-isolation-2026-12-15/);
  assert.match(create, /CLOUDFLARE_PRODUCTION_D1_CREATE_TOKEN/);
  assert.match(create, /faneva-v2-production-db/);
  assert.match(create, /Production D1 already exists; refusing to adopt or overwrite it/);
  assert.match(create, /60017657-0fd2-43c7-89d4-cad3be6ebaec/);
  assert.match(create, /db0a27e3-898c-4116-8730-7bd1da0a1a10/);
  assert.doesNotMatch(create, /wrangler\s+deploy|migrations\s+apply/);
});

test("Production Worker deployment is manual, isolated and maintenance-only", () => {
  assert.match(deploy, /workflow_dispatch:/);
  assert.match(deploy, /DEPLOY_FANEVA_V2_PRODUCTION_WORKER_MAINTENANCE/);
  assert.match(deploy, /refs\/heads\/prepare-production-worker-isolation-2026-12-15/);
  assert.match(deploy, /CLOUDFLARE_PRODUCTION_WORKER_DEPLOY_TOKEN/);
  assert.match(deploy, /CLOUDFLARE_PRODUCTION_D1_READ_TOKEN/);
  assert.match(deploy, /migration_run_id:/);
  assert.match(deploy, /actions: read/);
  assert.match(deploy, /\.head_sha == \$sha/);
  assert.match(deploy, /\.conclusion == "success"/);
  assert.match(deploy, /production-d1-initial-migrations\.yml/);
  assert.match(deploy, /Verify deployed Worker and D1 bindings \(read-only\)/);
  assert.match(deploy, /production-readonly-preflight\.mjs/);
  assert.match(deploy, /workers_dev = true/);
  assert.match(deploy, /preview_urls = false/);
  assert.match(deploy, /FANEVA_PRODUCTION_MAINTENANCE_MODE = "true"/);
  assert.match(deploy, /PRODUCTION_D1_IDENTITY_AND_MIGRATIONS=PASS/);
  assert.match(deploy, /SELECT name FROM d1_migrations ORDER BY name/);
  assert.match(deploy, /wrangler deploy --config/);
  assert.doesNotMatch(deploy, /FANEVA_PRODUCTION_MAINTENANCE_MODE = "false"/);
  assert.match(deploy, /test "\$PRODUCTION_D1_ID" != "60017657-0fd2-43c7-89d4-cad3be6ebaec"/);
  assert.match(deploy, /test "\$PRODUCTION_D1_ID" != "db0a27e3-898c-4116-8730-7bd1da0a1a10"/);
});
