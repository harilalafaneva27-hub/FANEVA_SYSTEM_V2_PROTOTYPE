import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const production = readFileSync(new URL("../wrangler.production.toml", import.meta.url), "utf8");
const staging = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");

test("Production Wrangler config is isolated and starts fail-closed", () => {
  assert.match(production, /^name = "faneva-v2-production-api"$/m);
  assert.match(production, /^workers_dev = false$/m);
  assert.match(production, /^preview_urls = false$/m);
  assert.match(production, /^FANEVA_ENVIRONMENT = "production"$/m);
  assert.match(production, /^FANEVA_PRODUCTION_MAINTENANCE_MODE = "true"$/m);
  assert.match(production, /^binding = "DB"$/m);
  assert.match(production, /^database_name = "faneva-v2-production-db"$/m);
  assert.match(production, /^database_id = "REPLACE_WITH_VERIFIED_PRODUCTION_DATABASE_ID"$/m);
  assert.match(production, /^migrations_dir = "migrations"$/m);
  assert.doesNotMatch(production, /faneva-v2-staging|faneva-v2-disposable/i);
  assert.doesNotMatch(production, /REPLACE_WITH_VERIFIED_STAGING_DATABASE_ID/i);
  assert.match(staging, /^name = "faneva-v2-staging-api"$/m);
  assert.match(staging, /^database_name = "faneva-v2-staging-db"$/m);
  assert.doesNotMatch(staging, /faneva-v2-production/i);
});
