import assert from "node:assert/strict";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const DATABASE_NAME = "faneva-v2-disposable-47779880941-1";
const DATABASE_ID = "60017657-0fd2-43c7-89d4-cad3be6ebaec";
const PRODUCT_CODE = process.env.INPUT_PRODUCT_CODE;
assert.equal(PRODUCT_CODE, "FNV-PUSH-20261212-01", "Unexpected disposable test product code");

const token = process.env.CLOUDFLARE_D1_READ_TOKEN;
assert.ok(token, "CLOUDFLARE_D1_READ_TOKEN is required");

async function api(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) {
    const errors = Array.isArray(body.errors) ? body.errors : [];
    throw new Error(`Cloudflare API failed HTTP ${response.status}: ${errors.map(e => e.message ?? e.code).join("; ")}`);
  }
  return body.result;
}

function assertSelectOnly(sql) {
  const normalized = sql.trim().replace(/;\\s*$/, "");
  assert.match(normalized, /^SELECT\\b/i, "Only SELECT statements are permitted");
  assert.ok(!normalized.includes(";"), "Multiple SQL statements are forbidden");
  assert.doesNotMatch(normalized, /\\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\\b/i,
    "Mutating or stateful SQL is forbidden");
  return normalized;
}

async function select(sql, params = []) {
  const result = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`, {
    method: "POST",
    body: JSON.stringify({ sql: assertSelectOnly(sql), params }),
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true,
    "D1 SELECT did not return exactly one successful result");
  return result[0].results ?? [];
}

async function main() {
  const identity = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}`);
  assert.equal(identity.uuid, DATABASE_ID, "Disposable D1 UUID mismatch");
  assert.equal(identity.name, DATABASE_NAME, "Disposable D1 name mismatch");
  console.log("TARGET_IDENTITY=PASS");

  const products = await select(
    "SELECT product_id,product_code,name,category,purchase_price_mga,selling_price_mga,is_active,version,created_at,updated_at FROM business_products WHERE product_code=?1",
    [PRODUCT_CODE]
  );
  assert.ok(products.length <= 1, "Test product code is not unique");
  const productId = products[0]?.product_id ?? null;
  const stocks = productId ? await select(
    "SELECT store_id,product_id,quantity,version,updated_at FROM business_stock WHERE product_id=?1 ORDER BY store_id",
    [productId]
  ) : [];
  const events = productId ? await select(
    "SELECT cursor,event_id,store_id,entity_type,entity_id,event_type,payload_json,created_at FROM sync_events WHERE entity_id=?1 AND entity_type IN ('PRODUCT','STOCK') ORDER BY cursor",
    [productId]
  ) : [];
  const mutations = productId ? await select(
    "SELECT mutation_id,idempotency_key,entity_type,action,status,response_json,server_cursor,created_at FROM sync_mutations WHERE entity_type IN ('PRODUCT','STOCK') AND json_extract(response_json,'$.entityId')=?1 ORDER BY created_at",
    [productId]
  ) : [];

  console.log("AUDIT_PRODUCT=" + JSON.stringify(products));
  console.log("AUDIT_STOCK_ROWS=" + JSON.stringify(stocks));
  console.log("AUDIT_PRODUCT_STOCK_EVENTS=" + JSON.stringify(events));
  console.log("AUDIT_PRODUCT_STOCK_MUTATIONS=" + JSON.stringify(mutations));
  console.log("AUDIT_SQL_MODE=SELECT_ONLY");
  console.log("AUDIT_COMPLETED=PASS");
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
