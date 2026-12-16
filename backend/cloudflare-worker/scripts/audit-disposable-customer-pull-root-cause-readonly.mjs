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
    throw new Error(`Cloudflare API failed HTTP ${response.status}: ${(body.errors ?? []).map(e => e.message ?? e.code).join("; ")}`);
  }
  return body.result;
}
function safeSql(sql) {
  const normalized = sql.trim().replace(/;\\s*$/, "");
  assert.match(normalized, /^SELECT\\b/i, "Only SELECT statements are permitted");
  assert.ok(!normalized.includes(";"), "Multiple SQL statements are forbidden");
  assert.doesNotMatch(normalized, /\\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\\b/i);
  return normalized;
}
async function select(sql, params = []) {
  const result = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`, {
    method: "POST", body: JSON.stringify({ sql: safeSql(sql), params })
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true, "D1 SELECT failed");
  return result[0].results ?? [];
}
async function main() {
  const identity = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}`);
  assert.equal(identity.uuid, DATABASE_ID);
  assert.equal(identity.name, DATABASE_NAME);
  console.log("TARGET_IDENTITY=PASS");

  const customers = await select(
    "SELECT customer_id,display_name,phone,address,credit_limit_mga,version,created_at,updated_at FROM business_customers ORDER BY customer_id"
  );
  const accounts = await select(
    "SELECT customer_id,store_id,credit_limit_mga,status,version,created_at,updated_at FROM business_customer_store_accounts ORDER BY store_id,customer_id"
  );
  const events = await select(
    "SELECT cursor,event_id,store_id,entity_type,entity_id,event_type,payload_json,created_at FROM sync_events WHERE entity_type IN ('CUSTOMER','CUSTOMER_ACCOUNT','SALE','DEBT_PAYMENT') ORDER BY cursor LIMIT 500"
  );
  const sales = await select(
    "SELECT sale_id,sale_number,store_id,customer_id,sale_type,total_mga,paid_mga,remaining_mga,status,created_at FROM business_sales ORDER BY created_at,sale_id LIMIT 500"
  );
  const payments = await select(
    "SELECT payment_id,customer_id,store_id,amount_mga,payment_method,created_at FROM business_debt_payments ORDER BY created_at,payment_id LIMIT 500"
  );
  const ledger = await select(
    "SELECT ledger_entry_id,customer_id,store_id,sale_id,payment_id,entry_type,delta_mga,created_at FROM business_customer_ledger ORDER BY created_at,ledger_entry_id LIMIT 500"
  );
  const missingSaleCustomers = sales.filter(x => x.sale_type === "CREDIT" && (!x.customer_id || !customers.some(c => c.customer_id === x.customer_id)));
  const missingPaymentCustomers = payments.filter(x => !customers.some(c => c.customer_id === x.customer_id));
  const eventCustomerIds = new Set();
  for (const e of events) {
    try {
      const p = JSON.parse(e.payload_json ?? "{}");
      for (const v of [e.entity_type === "CUSTOMER" || e.entity_type === "CUSTOMER_ACCOUNT" ? e.entity_id : null,
        p.customerId, p.payload?.customerId, p.payload?.entityId]) {
        if (typeof v === "string" && v.length) eventCustomerIds.add(v);
      }
    } catch { /* preserve malformed payload in raw event output for inspection */ }
  }
  const eventIdsWithoutMaster = [...eventCustomerIds].filter(id => !customers.some(c => c.customer_id === id));
  console.log("AUDIT_CUSTOMERS=" + JSON.stringify(customers));
  console.log("AUDIT_CUSTOMER_ACCOUNTS=" + JSON.stringify(accounts));
  console.log("AUDIT_CUSTOMER_RELATED_EVENTS=" + JSON.stringify(events));
  console.log("AUDIT_SALES=" + JSON.stringify(sales));
  console.log("AUDIT_DEBT_PAYMENTS=" + JSON.stringify(payments));
  console.log("AUDIT_CUSTOMER_LEDGER=" + JSON.stringify(ledger));
  console.log("AUDIT_CREDIT_SALES_WITH_MISSING_CUSTOMER_MASTER=" + JSON.stringify(missingSaleCustomers));
  console.log("AUDIT_PAYMENTS_WITH_MISSING_CUSTOMER_MASTER=" + JSON.stringify(missingPaymentCustomers));
  console.log("AUDIT_EVENT_CUSTOMER_IDS_WITHOUT_MASTER=" + JSON.stringify(eventIdsWithoutMaster));
  console.log("AUDIT_SQL_MODE=SELECT_ONLY");
  console.log("AUDIT_COMPLETED=PASS");
}
main().catch(error => { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; });
