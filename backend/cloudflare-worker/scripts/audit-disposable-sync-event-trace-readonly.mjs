import assert from "node:assert/strict";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const DATABASE_NAME = "faneva-v2-disposable-47779880941-1";
const DATABASE_ID = "60017657-0fd2-43c7-89d4-cad3be6ebaec";
const token = process.env.CLOUDFLARE_D1_READ_TOKEN;
assert.ok(token, "CLOUDFLARE_D1_READ_TOKEN is required");

async function api(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(options.headers ?? {}) },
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
  assert.match(normalized, /^SELECT\\b/i);
  assert.ok(!normalized.includes(";"));
  assert.doesNotMatch(normalized, /\\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\\b/i);
  return normalized;
}
async function select(sql) {
  const result = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`, {
    method: "POST", body: JSON.stringify({ sql: assertSelectOnly(sql), params: [] }),
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true);
  return result[0].results ?? [];
}
function collectCustomerIds(value, out = new Set()) {
  if (!value || typeof value !== "object") return out;
  for (const [key, item] of Object.entries(value)) {
    if (/^(customerId|customer_id|sourceCustomerId)$/i.test(key) && typeof item === "string") out.add(item);
    if (item && typeof item === "object") collectCustomerIds(item, out);
  }
  return out;
}
async function main() {
  const identity = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}`);
  assert.equal(identity.uuid, DATABASE_ID);
  assert.equal(identity.name, DATABASE_NAME);
  console.log("TARGET_IDENTITY=PASS");

  const products = await select("SELECT product_id,product_code,name,version FROM business_products WHERE product_code='TSF001' OR name='TEST_SYNC_FANEVA_001' ORDER BY product_code");
  const customers = await select("SELECT customer_id,display_name,version FROM business_customers ORDER BY created_at");
  const accounts = await select("SELECT customer_id,store_id,status,version FROM business_customer_store_accounts ORDER BY created_at");
  const events = await select("SELECT cursor,event_id,store_id,entity_type,entity_id,event_type,payload_json FROM sync_events ORDER BY cursor LIMIT 500");
  const mutations = await select("SELECT mutation_id,idempotency_key,entity_type,action,status,response_json,server_cursor,created_at FROM sync_mutations ORDER BY created_at LIMIT 500");

  const customerIds = new Set(customers.map(x => x.customer_id));
  const refs = [];
  const summarizedEvents = events.map(row => {
    let payload = {};
    try { payload = JSON.parse(row.payload_json); } catch {}
    const found = [...collectCustomerIds(payload)];
    for (const id of found) customerIds.add(id);
    refs.push(...found.map(id => ({ cursor: row.cursor, entityType: row.entity_type, entityId: row.entity_id, customerId: id })));
    return {
      cursor: row.cursor, eventId: row.event_id, storeId: row.store_id,
      entityType: row.entity_type, entityId: row.entity_id, eventType: row.event_type,
      payloadEntityId: payload.entityId ?? null, version: payload.version ?? null,
      mutationId: payload.mutationId ?? null, idempotencyKey: payload.idempotencyKey ?? null,
      customerIds: found,
      payloadKeys: Object.keys(payload.payload ?? {}),
    };
  });
  const customerSet = [...customerIds];
  const customerRowsById = await select("SELECT customer_id,display_name,version FROM business_customers ORDER BY customer_id");
  const missingCustomerRefs = refs.filter(x => !customerRowsById.some(c => c.customer_id === x.customerId));
  const productMutationSummary = mutations.filter(x => x.entity_type === "PRODUCT").map(x => ({
    mutationId: x.mutation_id, idempotencyKey: x.idempotency_key, status: x.status,
    serverCursor: x.server_cursor, response: (() => { try { const r=JSON.parse(x.response_json); return {entityId:r.entityId,version:r.version,status:r.status}; } catch { return null; } })()
  }));

  console.log("AUDIT_PRODUCTS=" + JSON.stringify(products));
  console.log("AUDIT_CUSTOMERS=" + JSON.stringify(customers));
  console.log("AUDIT_CUSTOMER_ACCOUNTS=" + JSON.stringify(accounts));
  console.log("AUDIT_ALL_EVENTS=" + JSON.stringify(summarizedEvents));
  console.log("AUDIT_CUSTOMER_REFERENCES=" + JSON.stringify(refs));
  console.log("AUDIT_CUSTOMER_IDS_WITHOUT_MASTER_ROW=" + JSON.stringify(missingCustomerRefs));
  console.log("AUDIT_PRODUCT_MUTATIONS=" + JSON.stringify(productMutationSummary));
  console.log("AUDIT_EVENT_COUNT=" + events.length);
  console.log("AUDIT_SQL_MODE=SELECT_ONLY");
  console.log("AUDIT_COMPLETED=PASS");
}
main().catch(error => { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; });
