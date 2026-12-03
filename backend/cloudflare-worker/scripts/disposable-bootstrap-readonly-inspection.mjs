import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const DATABASE_NAME = "faneva-v2-disposable-46154399479-1";
const DATABASE_ID = "6ea4e62c-d611-4217-a198-bb88d276b1e9";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing protected value: ${name}`);
  return value;
}
async function api(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    signal: AbortSignal.timeout(20000),
    headers: {
      authorization: `Bearer ${required("CLOUDFLARE_D1_READ_TOKEN")}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    throw new Error(`Cloudflare read-only request failed (HTTP ${response.status}); response details suppressed.`);
  }
  return body.result;
}
async function select(sql) {
  assert.match(sql, /^\s*SELECT\b/i, "Only SELECT statements are permitted");
  assert.ok(!sql.includes(";"), "Multiple SQL statements are prohibited");
  const result = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`, {
    method: "POST",
    body: JSON.stringify({ sql, params: [] }),
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true,
    "D1 SELECT did not return one successful result");
  const meta = result[0].meta ?? {};
  assert.equal(Number(meta.rows_written ?? 0), 0, "Read-only query reported rows written");
  assert.notEqual(meta.changed_db, true, "Read-only query reported database changes");
  return result[0].results ?? [];
}
async function main() {
  assert.equal(required("INPUT_ENVIRONMENT"), "staging");
  assert.equal(required("INPUT_DATABASE_NAME"), DATABASE_NAME);
  assert.equal(required("INPUT_DATABASE_ID"), DATABASE_ID);
  assert.equal(required("INPUT_CONFIRM_DATABASE_NAME"), DATABASE_NAME);
  assert.equal(required("INPUT_CONFIRM_DATABASE_ID"), DATABASE_ID);

  const identity = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}`);
  assert.equal(identity.name, DATABASE_NAME);
  assert.equal(identity.uuid, DATABASE_ID);
  console.log("EXACT_DISPOSABLE_D1_IDENTITY=PASS");

  const rows = await select(
    "SELECT bootstrap_id,status,issued_at,expires_at,failed_attempts,max_attempts,consumed_at,consumed_by_principal_id FROM owner_bootstrap ORDER BY issued_at,bootstrap_id"
  );
  const now = Math.floor(Date.now() / 1000);
  const safeRows = rows.map((row, index) => ({
    record: index + 1,
    reference: createHash("sha256").update(String(row.bootstrap_id)).digest("hex").slice(0, 12),
    status: row.status,
    issuedAtUtc: new Date(Number(row.issued_at) * 1000).toISOString(),
    expiresAtUtc: new Date(Number(row.expires_at) * 1000).toISOString(),
    expired: Number(row.expires_at) <= now,
    failedAttempts: Number(row.failed_attempts),
    maxAttempts: Number(row.max_attempts),
    consumed: row.consumed_at !== null,
    hasConsumingPrincipal: row.consumed_by_principal_id !== null,
  }));
  console.log("BOOTSTRAP_RECORD_COUNT=" + rows.length);
  console.log("BOOTSTRAP_RECORDS_SAFE_DETAIL=" + JSON.stringify(safeRows));
  console.log("MODE=READ_ONLY_SELECT_ONLY");
  console.log("NO_INSERT_UPDATE_DELETE_MIGRATION_OR_RESET=YES");
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
