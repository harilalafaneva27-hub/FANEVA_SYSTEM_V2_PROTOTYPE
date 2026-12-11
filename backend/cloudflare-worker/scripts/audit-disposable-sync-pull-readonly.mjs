import assert from "node:assert/strict";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const DATABASE_NAME = "faneva-v2-disposable-47779880941-1";
const DATABASE_ID = "60017657-0fd2-43c7-89d4-cad3be6ebaec";
const PRODUCT_CODE = "STP001";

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

async function select(sql) {
  const result = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`, {
    method: "POST",
    body: JSON.stringify({ sql: assertSelectOnly(sql), params: [] }),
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

  const product = await select(
    "SELECT product_id,product_code,name,category,purchase_price_mga,selling_price_mga,is_active,version,created_at,updated_at FROM business_products WHERE product_code='STP001'"
  );
  const customers = await select(
    "SELECT customer_id,display_name,version,created_at,updated_at FROM business_customers ORDER BY created_at"
  );
  const customerAccounts = await select(
    "SELECT customer_id,store_id,status,version,created_at,updated_at FROM business_customer_store_accounts ORDER BY created_at"
  );
  const customerEvents = await select(
    "SELECT cursor,event_id,store_id,entity_type,entity_id,event_type,payload_json,created_at FROM sync_events WHERE entity_type IN ('CUSTOMER','CUSTOMER_ACCOUNT') ORDER BY cursor LIMIT 100"
  );
  const productEvents = await select(
    "SELECT cursor,event_id,store_id,entity_type,entity_id,event_type,payload_json,created_at FROM sync_events WHERE entity_type='PRODUCT' AND json_extract(payload_json,'$.payload.productCode')='STP001' ORDER BY cursor"
  );
  const productMutations = product.length
    ? await select("SELECT mutation_id,idempotency_key,entity_type,action,status,response_json,server_cursor,created_at FROM sync_mutations WHERE entity_type='PRODUCT' AND entity_id='" + String(product[0].product_id).replace(/'/g, "''") + "' ORDER BY created_at")
    : [];

  console.log("AUDIT_PRODUCT_STP001=" + JSON.stringify(product));
  console.log("AUDIT_CUSTOMERS=" + JSON.stringify(customers));
  console.log("AUDIT_CUSTOMER_STORE_ACCOUNTS=" + JSON.stringify(customerAccounts));
  console.log("AUDIT_CUSTOMER_EVENTS=" + JSON.stringify(customerEvents));
  console.log("AUDIT_PRODUCT_EVENTS=" + JSON.stringify(productEvents));
  console.log("AUDIT_PRODUCT_MUTATIONS=" + JSON.stringify(productMutations));
  console.log("AUDIT_SQL_MODE=SELECT_ONLY");
  console.log("AUDIT_COMPLETED=PASS");
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
