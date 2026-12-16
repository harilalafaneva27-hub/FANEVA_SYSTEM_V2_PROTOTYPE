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
function extractCustomerRefs(event) {
  let payload;
  try { payload = JSON.parse(event.payload_json ?? "{}"); } catch { return []; }
  const refs = [
    event.entity_type === "CUSTOMER" || event.entity_type === "CUSTOMER_ACCOUNT" ? event.entity_id : null,
    payload.customerId,
    payload.customer_id,
    payload.payload?.customerId,
    payload.payload?.customer_id,
  ];
  return [...new Set(refs.filter(value => typeof value === "string" && value.length > 0))];
}
async function main() {
  const identity = await api(`/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}`);
  assert.equal(identity.uuid, DATABASE_ID);
  assert.equal(identity.name, DATABASE_NAME);
  console.log("TARGET_IDENTITY=PASS");

  // Select only identity and relationship fields; never retrieve customer names,
  // phone numbers, addresses, payment notes, monetary amounts, or raw payloads.
  const customers = await select(
    "SELECT customer_id,version FROM business_customers ORDER BY customer_id"
  );
  const accounts = await select(
    "SELECT customer_id,store_id,status,version FROM business_customer_store_accounts ORDER BY store_id,customer_id"
  );
  const events = await select(
    "SELECT cursor,event_id,store_id,entity_type,entity_id,event_type,payload_json FROM sync_events WHERE entity_type IN ('CUSTOMER','CUSTOMER_ACCOUNT','SALE','DEBT_PAYMENT') ORDER BY cursor LIMIT 500"
  );
  const sales = await select(
    "SELECT sale_id,store_id,customer_id,sale_type,status FROM business_sales ORDER BY sale_id LIMIT 500"
  );
  const payments = await select(
    "SELECT payment_id,customer_id,store_id FROM business_debt_payments ORDER BY payment_id LIMIT 500"
  );
  const ledger = await select(
    "SELECT ledger_entry_id,customer_id,store_id,sale_id,payment_id,entry_type FROM business_customer_ledger ORDER BY ledger_entry_id LIMIT 500"
  );

  const customerIds = new Set(customers.map(row => row.customer_id));
  const missingCreditSales = sales
    .filter(row => row.sale_type === "CREDIT" && (!row.customer_id || !customerIds.has(row.customer_id)))
    .map(row => ({ saleId: row.sale_id, storeId: row.store_id, customerId: row.customer_id ?? null, status: row.status }));
  const missingPaymentCustomers = payments
    .filter(row => !customerIds.has(row.customer_id))
    .map(row => ({ paymentId: row.payment_id, storeId: row.store_id, customerId: row.customer_id }));
  const eventRefs = events.flatMap(event => extractCustomerRefs(event).map(customerId => ({
    cursor: event.cursor, eventId: event.event_id, storeId: event.store_id,
    entityType: event.entity_type, entityId: event.entity_id,
    eventType: event.event_type, customerId
  })));
  const missingEventRefs = eventRefs.filter(row => !customerIds.has(row.customerId));
  const eventSummary = events.map(event => ({
    cursor: event.cursor, eventId: event.event_id, storeId: event.store_id,
    entityType: event.entity_type, entityId: event.entity_id, eventType: event.event_type
  }));

  console.log("AUDIT_COUNTS=" + JSON.stringify({
    customers: customers.length, customerAccounts: accounts.length,
    customerRelatedEvents: events.length, sales: sales.length,
    debtPayments: payments.length, customerLedgerEntries: ledger.length
  }));
  console.log("AUDIT_CUSTOMER_IDS=" + JSON.stringify(customers.map(row => row.customer_id)));
  console.log("AUDIT_CUSTOMER_ACCOUNT_LINKS=" + JSON.stringify(accounts));
  console.log("AUDIT_CUSTOMER_RELATED_EVENT_INDEX=" + JSON.stringify(eventSummary));
  console.log("AUDIT_EVENT_CUSTOMER_REFERENCES=" + JSON.stringify(eventRefs));
  console.log("AUDIT_CREDIT_SALES_WITH_MISSING_CUSTOMER_MASTER=" + JSON.stringify(missingCreditSales));
  console.log("AUDIT_PAYMENTS_WITH_MISSING_CUSTOMER_MASTER=" + JSON.stringify(missingPaymentCustomers));
  console.log("AUDIT_EVENT_CUSTOMER_REFERENCES_WITHOUT_MASTER=" + JSON.stringify(missingEventRefs));
  console.log("AUDIT_LEDGER_RELATIONSHIPS=" + JSON.stringify(ledger));
  console.log("AUDIT_SQL_MODE=SELECT_ONLY");
  console.log("AUDIT_PERSONAL_DATA_OUTPUT=MINIMIZED");
  console.log("AUDIT_COMPLETED=PASS");
}
main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
