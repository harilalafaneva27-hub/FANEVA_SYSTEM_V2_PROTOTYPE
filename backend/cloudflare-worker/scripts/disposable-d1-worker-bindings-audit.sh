#!/usr/bin/env bash
set -euo pipefail

: "${CLOUDFLARE_WORKER_READ_TOKEN:?Missing Workers Scripts Read token}"
: "${CLOUDFLARE_ACCOUNT_ID:?Missing Cloudflare account ID}"

api="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}"
target_d1="35bc65fb-2574-4d45-a9e2-0a197b8c9fd3"
protected_staging_d1="db0a27e3-898c-4116-8730-7bd1da0a1a10"
protected_roundtrip_d1="9123b4c4-49b5-411a-a583-a1b3d65aab0d"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
headers=(-H "Authorization: Bearer ${CLOUDFLARE_WORKER_READ_TOKEN}" -H "Content-Type: application/json")

http_code="$(curl --silent --show-error --output "$tmp/scripts.json" --write-out "%{http_code}" "${headers[@]}" "$api/workers/scripts")"
if [[ "$http_code" != "200" ]] || ! jq -e '.success == true and (.result | type == "array")' "$tmp/scripts.json" >/dev/null; then
  echo "::error::Unable to enumerate Worker scripts with read-only token (HTTP $http_code)."
  exit 1
fi

mapfile -t scripts < <(jq -r '.result[]? | .id // empty' "$tmp/scripts.json" | sort -u)
printf 'WORKER_SCRIPT_COUNT=%s\n' "${#scripts[@]}"
if [[ ${#scripts[@]} -eq 0 ]]; then
  echo "::error::No Worker scripts were returned; refusing to infer absence of bindings."
  exit 1
fi

matches=0
for name in "${scripts[@]}"; do
  safe_name="$(printf '%s' "$name" | tr -cd 'A-Za-z0-9._-')"
  [[ -n "$safe_name" ]] || { echo "::error::Unexpected Worker script identifier."; exit 1; }
  code="$(curl --silent --show-error --output "$tmp/settings.json" --write-out "%{http_code}" "${headers[@]}" "$api/workers/scripts/$name/settings")"
  if [[ "$code" != "200" ]] || ! jq -e '.success == true and (.result.bindings | type == "array")' "$tmp/settings.json" >/dev/null; then
    echo "::error::Could not inspect settings for Worker '$safe_name' (HTTP $code); audit is incomplete."
    exit 1
  fi

  if jq -e --arg id "$target_d1" 'any(.result.bindings[]?; .type == "d1" and .id == $id)' "$tmp/settings.json" >/dev/null; then
    printf 'TARGET_D1_BINDING_FOUND=%s\n' "$safe_name"
    matches=$((matches + 1))
  fi
  if jq -e --arg id "$protected_staging_d1" 'any(.result.bindings[]?; .type == "d1" and .id == $id)' "$tmp/settings.json" >/dev/null; then
    printf 'PROTECTED_STAGING_D1_BINDING=%s\n' "$safe_name"
  fi
  if jq -e --arg id "$protected_roundtrip_d1" 'any(.result.bindings[]?; .type == "d1" and .id == $id)' "$tmp/settings.json" >/dev/null; then
    printf 'PROTECTED_ROUNDTRIP_D1_BINDING=%s\n' "$safe_name"
  fi
done

if [[ "$matches" -eq 0 ]]; then
  echo "TARGET_D1_BINDING_MATCHES=0"
  echo "WORKER_BINDING_AUDIT=PASS_NO_WORKER_BINDING_FOUND"
else
  echo "TARGET_D1_BINDING_MATCHES=$matches"
  echo "WORKER_BINDING_AUDIT=FOUND_REFERENCES"
fi
echo "MODE=READ_ONLY"
echo "NO_WORKER_DEPLOYED=YES"
echo "NO_D1_WRITES_OR_MIGRATIONS=YES"
