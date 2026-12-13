#!/usr/bin/env bash
set -euo pipefail

: "${CLOUDFLARE_D1_READ_TOKEN:?Missing D1 read token}"
: "${CLOUDFLARE_WORKER_READ_TOKEN:?Missing Workers Scripts read token}"
: "${CLOUDFLARE_ACCOUNT_ID:?Missing staging account ID}"
: "${FANEVA_V2_STAGING_D1_ID:?Missing expected staging D1 UUID}"

expected_d1="db0a27e3-898c-4116-8730-7bd1da0a1a10"
expected_worker="faneva-v2-staging-api"
config="wrangler.toml"

[[ "$FANEVA_V2_STAGING_D1_ID" == "$expected_d1" ]] || { echo "Configured D1 UUID does not match approved staging UUID." >&2; exit 10; }
[[ -f "$config" ]] || { echo "Missing $config in backend/cloudflare-worker." >&2; exit 11; }
grep -Fq "name = \"$expected_worker\"" "$config" || { echo "Wrangler worker name mismatch." >&2; exit 12; }
grep -Fq 'database_id = "REPLACE_WITH_VERIFIED_STAGING_DATABASE_ID"' "$config" || { echo "Wrangler config must retain the protected D1 ID placeholder." >&2; exit 13; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
api="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
curl --fail --silent --show-error -H "Authorization: Bearer $CLOUDFLARE_D1_READ_TOKEN" "$api/d1/database/$expected_d1" -o "$tmp/d1.json"
jq -e --arg id "$expected_d1" '.success == true and .result.uuid == $id and .result.name == "faneva-v2-staging-db"' "$tmp/d1.json" >/dev/null || { echo "Cloudflare D1 identity verification failed." >&2; exit 14; }

curl --fail --silent --show-error -H "Authorization: Bearer $CLOUDFLARE_WORKER_READ_TOKEN" "$api/workers/scripts/$expected_worker/settings" -o "$tmp/worker.json"
jq -e --arg id "$expected_d1" '
  .success == true and
  any(.result.bindings[]?; .type == "d1" and .name == "DB" and .id == $id)
' "$tmp/worker.json" >/dev/null || { echo "Live Worker DB binding does not match approved staging D1." >&2; exit 15; }

d1_query() {
  local sql="$1"
  local output="$2"
  curl --fail --silent --show-error \
    -H "Authorization: Bearer $CLOUDFLARE_D1_READ_TOKEN" \
    -H "Content-Type: application/json" \
    "$api/d1/database/$expected_d1/query" \
    --data "$(jq -n --arg sql "$sql" '{sql:$sql}')" \
    -o "$output"
  jq -e '.success == true and .result[0].success == true' "$output" >/dev/null || {
    echo "Read-only D1 query failed during staging migration-state preflight." >&2
    exit 16
  }
}

d1_query "SELECT name FROM sqlite_master WHERE type='table' AND name='d1_migrations'" "$tmp/migration-table.json"
if jq -e '.result[0].results | length == 1' "$tmp/migration-table.json" >/dev/null; then
  d1_query "SELECT name FROM d1_migrations ORDER BY name" "$tmp/migrations.json"
  expected_migrations_0009='["0001_device_registry","0002_owner_bootstrap_sessions","0003_authoritative_business_ledger","0004_auth_credential_hardening","0005_store_attributed_customer_ledger","0006_security_audit_chain","0007_auth_password_hash_iterations","0008_customer_store_accounts","0009_sync_mutation_store_scope"]'
  expected_migrations_0010='["0001_device_registry","0002_owner_bootstrap_sessions","0003_authoritative_business_ledger","0004_auth_credential_hardening","0005_store_attributed_customer_ledger","0006_security_audit_chain","0007_auth_password_hash_iterations","0008_customer_store_accounts","0009_sync_mutation_store_scope","0010_admin_device_recovery"]'
  jq -e --argjson expected9 "$expected_migrations_0009" --argjson expected10 "$expected_migrations_0010" '
    ([.result[0].results[].name | sub("\\.sql$"; "")] as $actual |
      ($actual == $expected9 or $actual == $expected10))
  ' "$tmp/migrations.json" >/dev/null || {
    echo "Staging D1 migration history is not an exact contiguous reviewed prefix 0001-0009 or 0001-0010." >&2
    exit 17
  }
  migration_count="$(jq -r '.result[0].results | length' "$tmp/migrations.json")"
  echo "STAGING_D1_MIGRATION_PROGRESS=$migration_count/10"
else
  echo "STAGING_D1_MIGRATION_PROGRESS=NOT_INITIALIZED"
fi

d1_query "SELECT name FROM sqlite_master WHERE type='table' AND name='auth_principals'" "$tmp/auth-table.json"
if jq -e '.result[0].results | length == 1' "$tmp/auth-table.json" >/dev/null; then
  d1_query "SELECT COUNT(*) AS active_admins FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE'" "$tmp/admin-count.json"
  active_admins="$(jq -r '.result[0].results[0].active_admins' "$tmp/admin-count.json")"
  [[ "$active_admins" =~ ^[0-9]+$ ]] || { echo "Active ADMIN count is not numeric." >&2; exit 18; }
  echo "STAGING_D1_ACTIVE_ADMIN_COUNT=$active_admins"
else
  echo "STAGING_D1_ACTIVE_ADMIN_COUNT=NOT_INITIALIZED"
fi


# Keep the existing Main Staging Worker fail-closed during every preflight.
# These are unauthenticated GET probes only; they do not mutate D1 or Worker state.
base_url="https://faneva-v2-staging-api.fanyaina29.workers.dev"
health_status="$(curl --silent --show-error -o "$tmp/health.json" -w '%{http_code}' "$base_url/health")"
[[ "$health_status" == "200" ]] || { echo "Main Staging /health is unavailable." >&2; exit 19; }
jq -e '.ok == true and .service == "faneva-v2-staging" and .environment == "staging" and .maintenanceMode == true' "$tmp/health.json" >/dev/null || {
  echo "Main Staging Worker is not confirmed in maintenance mode; refusing preflight." >&2
  exit 20
}
ready_status="$(curl --silent --show-error -o "$tmp/ready.json" -w '%{http_code}' "$base_url/ready")"
[[ "$ready_status" == "200" ]] || { echo "Main Staging /ready is unavailable." >&2; exit 21; }
jq -e '.ok == true and .service == "faneva-v2-staging" and .environment == "staging" and .database == "ready" and .migrations == "verified" and .maintenanceMode == true' "$tmp/ready.json" >/dev/null || {
  echo "Main Staging readiness or maintenance-mode verification failed." >&2
  exit 22
}
echo "STAGING_WORKER_HEALTH_READY_AND_MAINTENANCE_ON=VERIFIED"

echo "STAGING_ACCOUNT_D1_UUID_LIVE_WORKER_BINDING_AND_WRANGLER_CONFIG=VERIFIED"
