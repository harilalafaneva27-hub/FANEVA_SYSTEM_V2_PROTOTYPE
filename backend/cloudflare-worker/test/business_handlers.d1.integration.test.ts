import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { applyBusinessSale } from "../src/business_transactions";
import { applyBusinessDebtPayment, applyBusinessTransfer } from "../src/business_transfer_debt";
import { manageFinancialAccount, openScheduledDailyFinancialSessions, readFinancialAccounts, readFinancialDashboard, transferFinancialAccount, syncBootstrap, syncPull, syncPush } from "../src/sync";
import { canonicalRequest, sha256Hex } from "../src/crypto";
import worker from "../src/index";
import type { BusinessMutationInput, BusinessSession } from "../src/business_handlers";

const db = (env as unknown as { DB: D1Database }).DB;
const uuid = () => crypto.randomUUID();
const now = Math.floor(Date.now() / 1000);

async function seedInitialOpening(
  accountId: string, storeId: string, accountType: string, amountMga: number, principalId: string,
): Promise<void> {
  const openingId=uuid(),idempotencyKey=uuid();
  await db.prepare(`INSERT INTO financial_account_openings
    (opening_id,account_id,store_id,amount_mga,reason,expected_account_version,idempotency_key,created_by,created_at)
    VALUES(?1,?2,?3,?4,'Test opening balance',1,?5,?6,?7)`)
    .bind(openingId,accountId,storeId,amountMga,idempotencyKey,principalId,now).run();
  await db.prepare(`INSERT INTO financial_transactions
    (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,payment_category,
     source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
    VALUES(?1,?2,?3,'OPENING_BALANCE','INFLOW',?4,?5,?5,'OPENING_BALANCE',?6,?7,
     'Test opening balance','CONFIRMED',?8,?9,?8)`)
    .bind(uuid(),storeId,accountId,amountMga,accountType,openingId,idempotencyKey,now,principalId).run();
  await db.prepare(`UPDATE financial_accounts SET opening_balance_status='SET',opening_balance_mga=?1,
    opening_balance_reason='Test opening balance',opening_balance_set_by=?2,opening_balance_set_at=?3,
    version=version+1 WHERE account_id=?4 AND store_id=?5 AND version=1`)
    .bind(amountMga,principalId,now,accountId,storeId).run();
}
let sharedAdmin: { principalId: string; deviceId: string; token: string };

interface Fixture {
  session: BusinessSession;
  customerId: string;
  productId: string;
  secondProductId: string;
  deviceId: string;
}

async function fixture(options: { role?: BusinessSession["role"]; stores?: string[]; stock?: number } = {}): Promise<Fixture> {
  const role = options.role ?? "ADMIN";
  let principalId: string;
  let deviceId: string;
  if (role === "ADMIN") {
    principalId = sharedAdmin.principalId;
    deviceId = sharedAdmin.deviceId;
  } else {
    principalId = "usr_" + uuid();
    deviceId = "dev_" + uuid().replace(/-/g, "").padEnd(64, "0").slice(0, 64);
    await db.prepare(`INSERT INTO device_registry
      (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at)
      VALUES(?1,'test-spki','ECDSA_P256_SHA256','ACTIVE',1,?2)`).bind(deviceId, now).run();
    await db.prepare(`INSERT INTO auth_principals
      (principal_id,username_normalized,password_hash,status,created_at,role,display_name)
      VALUES(?1,?2,'test-hash','ACTIVE',?3,?4,'D1 integration test')`)
      .bind(principalId, principalId, now, role).run();
  }
  const customerId = uuid();
  const productId = uuid();
  const secondProductId = uuid();
  await db.prepare(`INSERT INTO business_customers
    (customer_id,display_name,phone,address,credit_limit_mga,version,created_at,updated_at)
    VALUES(?1,'Customer D1','','',100000,1,?2,?2)`).bind(customerId, now).run();
  await db.prepare(`INSERT INTO business_customer_store_accounts
    (customer_id,store_id,credit_limit_mga,status,version,created_at,updated_at)
    VALUES(?1,'A1',100000,'ACTIVE',1,?2,?2),(?1,'A2',100000,'ACTIVE',1,?2,?2)`)
    .bind(customerId, now).run();

  for (const [id, code, name, price] of [
    [productId, "D1-" + uuid().slice(0, 8), "D1 Product One", 1000],
    [secondProductId, "D1-" + uuid().slice(0, 8), "D1 Product Two", 2000]
  ] as const) {
    await db.prepare(`INSERT INTO business_products
      (product_id,product_code,name,category,purchase_price_mga,selling_price_mga,is_active,version,created_at,updated_at)
      VALUES(?1,?2,?3,'',100,?4,1,1,?5,?5)`).bind(id, code, name, price, now).run();
  }

  await db.prepare(`INSERT INTO business_stock(store_id,product_id,quantity,version,updated_at)
    VALUES('A1',?1,?2,1,?3)`).bind(productId, options.stock ?? 10, now).run();
  await db.prepare(`INSERT INTO business_stock(store_id,product_id,quantity,version,updated_at)
    VALUES('A2',?1,3,4,?2)`).bind(productId, now).run();
  await db.prepare(`INSERT INTO business_stock(store_id,product_id,quantity,version,updated_at)
    VALUES('A1',?1,10,1,?2)`).bind(secondProductId, now).run();

  return {
    session: { principalId, deviceId, role, storeIds: options.stores ?? ["A1", "A2"] },
    customerId, productId, secondProductId, deviceId
  };
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function p1363ToDer(raw: Uint8Array): Uint8Array {
  const integer = (part: Uint8Array) => {
    let start = 0;
    while (start < part.length - 1 && part[start] === 0) start++;
    let value = part.slice(start);
    if (value[0] & 0x80) value = new Uint8Array([0, ...value]);
    return new Uint8Array([0x02, value.length, ...value]);
  };
  const r = integer(raw.slice(0, 32));
  const s = integer(raw.slice(32));
  const sequence = new Uint8Array([...r, ...s]);
  return new Uint8Array([0x30, sequence.length, ...sequence]);
}

async function signedWorkerRequest(
  pair: CryptoKeyPair,
  deviceId: string,
  token: string,
  path: string,
  body: unknown,
  nonce = uuid().replace(/-/g, "").slice(0, 32)
): Promise<Request> {
  const bodyText = JSON.stringify(body);
  const timestamp = Math.floor(Date.now() / 1000).toString().padStart(10, "0");
  const bodyHash = await sha256Hex(new TextEncoder().encode(bodyText));
  const message = canonicalRequest({
    method: "POST", pathname: path, timestamp, nonce, deviceId, bodySha256: bodyHash
  });
  const messageCopy = new Uint8Array(message.byteLength);
  messageCopy.set(message);
  const raw = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, pair.privateKey, messageCopy.buffer as ArrayBuffer
  ));
  return new Request("https://faneva-v2-d1.test" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Authorization": "Bearer " + token,
      "X-Faneva-Device-Id": deviceId,
      "X-Faneva-Timestamp": timestamp,
      "X-Faneva-Nonce": nonce,
      "X-Faneva-Signature": base64Url(p1363ToDer(raw))
    },
    body: bodyText
  });
}

async function registerSession(principalId: string, deviceId: string, stores: string[]): Promise<string> {
  const token = uuid().replace(/-/g, "").padEnd(43, "A").slice(0, 43);
  const digest = await sha256Hex(new TextEncoder().encode(token));
  await db.prepare(`INSERT INTO auth_sessions
    (session_id,token_sha256_hex,principal_id,device_id,created_at,expires_at)
    VALUES(?1,?2,?3,?4,?5,?6)`)
    .bind("ses_" + uuid(), digest, principalId, deviceId, now, now + 3600).run();
  for (const store of stores) {
    await db.prepare(`INSERT INTO auth_store_grants
      (principal_id,store_id,granted_at,granted_by_principal_id)
      VALUES(?1,?2,?3,?1)`).bind(principalId, store, now).run();
  }
  return token;
}

async function signedPrincipal(role: "ADMIN" | "GERANT" | "VENDEUR", stores: string[]) {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
  );
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const deviceId = "dev_" + await sha256Hex(spki);
  const existing = await db.prepare("SELECT principal_id FROM auth_principals WHERE role=?1 AND status='ACTIVE' LIMIT 1")
    .bind(role).first<{ principal_id: string }>();
  const principalId = existing?.principal_id ?? ("usr_" + uuid());
  await db.prepare("INSERT INTO device_registry (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at) VALUES(?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3)")
    .bind(deviceId, base64Url(spki), now).run();
  if (!existing) {
    await db.prepare("INSERT INTO auth_principals (principal_id,username_normalized,password_hash,status,created_at,role,display_name) VALUES(?1,?2,'test-hash','ACTIVE',?3,?4,'Cash Flow integration test')")
      .bind(principalId, principalId, now, role).run();
  }
  const storePlaceholders = stores.map((_, index) => "?" + (index + 2)).join(",");
  await db.prepare("DELETE FROM auth_store_grants WHERE principal_id=?1 AND store_id NOT IN (" + storePlaceholders + ")")
    .bind(principalId, ...stores).run();
  for (const store of stores) {
    await db.prepare("INSERT OR IGNORE INTO auth_store_grants (principal_id,store_id,granted_at,granted_by_principal_id) VALUES(?1,?2,?3,?1)")
      .bind(principalId, store, now).run();
  }
  const token = await registerSession(principalId, deviceId, []);
  return { pair, deviceId, token, principalId };
}

function syncRequest(path: string, body: unknown, auth: { deviceId: string; token: string } = sharedAdmin): Request {
  return new Request("https://d1-worker.test" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Authorization": "Bearer " + auth.token,
      "X-Faneva-Device-Id": auth.deviceId
    },
    body: JSON.stringify(body)
  });
}

function saleMutation(f: Fixture, overrides: Partial<BusinessMutationInput> = {}): BusinessMutationInput {
  return {
    mutationId: uuid(),
    idempotencyKey: uuid(),
    entityType: "SALE",
    action: "CREATE",
    entityId: uuid(),
    expectedVersion: 0,
    storeId: "A1",
    payload: {
      saleNumber: "D1-SALE-" + uuid(),
      saleType: "CREDIT",
      customerId: f.customerId,
      paidMga: 200,
      paymentMethod: "CASH",
      items: [{ productId: f.productId, quantity: 2 }]
    },
    ...overrides
  };
}

describe("D1-backed authoritative business handlers", () => {
  beforeAll(async () => {
    const principalId = "usr_" + uuid();
    const deviceId = "dev_" + uuid().replace(/-/g, "").padEnd(64, "0").slice(0, 64);
    await db.prepare(`INSERT INTO device_registry
      (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at)
      VALUES(?1,'test-spki','ECDSA_P256_SHA256','ACTIVE',1,?2)`).bind(deviceId, now).run();
    await db.prepare(`INSERT INTO auth_principals
      (principal_id,username_normalized,password_hash,status,created_at,role,display_name)
      VALUES(?1,?2,'test-hash','ACTIVE',?3,'ADMIN','D1 integration admin')`)
      .bind(principalId, principalId, now).run();
    const token = await registerSession(principalId, deviceId, ["A1", "A2"]);
    sharedAdmin = { principalId, deviceId, token };
    const result = await db.prepare("SELECT COUNT(*) AS n FROM business_products").first<{ n: number }>();
    expect(result).not.toBeNull();
  });

  it("accepts signed Android-compatible push/pull/bootstrap requests through the Worker entrypoint and rejects nonce replay", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    );
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const deviceId = "dev_" + await sha256Hex(spki);
    await db.prepare(`INSERT INTO device_registry
      (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at)
      VALUES(?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3)`)
      .bind(deviceId, base64Url(spki), now).run();
    const token = await registerSession(sharedAdmin.principalId, deviceId, []);
    const productId = uuid();
    const pushBody = {
      protocolVersion: 1,
      mutations: [{
        mutationId: uuid(), idempotencyKey: uuid(), entityType: "PRODUCT", action: "UPSERT",
        entityId: productId, expectedVersion: 0,
        payload: { productCode: "SIGNED-" + uuid().slice(0, 8), name: "Signed Route Product",
          category: "Signed", purchasePriceMga: 700, sellingPriceMga: 1100, isActive: true }
      }]
    };
    const nonce = uuid().replace(/-/g, "").slice(0, 32);
    const signedPush = await signedWorkerRequest(pair, deviceId, token, "/v1/sync/push", pushBody, nonce);
    const pushResponse = await worker.fetch(signedPush, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(pushResponse.status).toBe(200);
    const pushResult = await pushResponse.json() as { results: Array<Record<string, unknown>> };
    expect(pushResult.results[0]).toMatchObject({ status: "APPLIED", entityId: productId, version: 1 });

    const replayRequest = await signedWorkerRequest(pair, deviceId, token, "/v1/sync/push", pushBody, nonce);
    const replayResponse = await worker.fetch(replayRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(replayResponse.status).toBe(409);
    expect(await replayResponse.json()).toMatchObject({ error: "REPLAY_DETECTED" });

    const pullRequest = await signedWorkerRequest(pair, deviceId, token, "/v1/sync/pull", { afterCursor: 0, limit: 100 });
    const pullResponse = await worker.fetch(pullRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(pullResponse.status).toBe(200);
    const pullBody = await pullResponse.json() as { events: Array<{ entityId: string; entityType: string }>; highWatermark: number };
    expect(pullBody.events.some(event => event.entityType === "PRODUCT" && event.entityId === productId)).toBe(true);
    expect(pullBody.highWatermark).toBeGreaterThan(0);

    const bootstrapRequest = await signedWorkerRequest(pair, deviceId, token, "/v1/sync/bootstrap", {});
    const bootstrapResponse = await worker.fetch(bootstrapRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(bootstrapResponse.status).toBe(200);
    const bootstrapBody = await bootstrapResponse.json() as {
      cursor: number; snapshot: { products: Array<Record<string, unknown>> }
    };
    expect(bootstrapBody.cursor).toBe(pullBody.highWatermark);
    expect(bootstrapBody.snapshot.products.some(row => row.product_id === productId)).toBe(true);
  });

  it("pushes authenticated SALE, TRANSFER and DEBT_PAYMENT through the signed Worker route and pulls their events", async () => {
    const f = await fixture();
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    );
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const deviceId = "dev_" + await sha256Hex(spki);
    await db.prepare(`INSERT INTO device_registry
      (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at)
      VALUES(?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3)`)
      .bind(deviceId, base64Url(spki), now).run();
    const token = await registerSession(f.session.principalId, deviceId, []);

    const sale = saleMutation(f);
    const transfer: BusinessMutationInput = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "TRANSFER", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { productId: f.productId, fromStoreId: "A1", toStoreId: "A2", quantity: 1, reason: "signed route test" }
    };
    const payment: BusinessMutationInput = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "DEBT_PAYMENT", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { customerId: f.customerId, amountMga: 500, paymentMethod: "MVOLA", note: "signed route test" }
    };
    const pushBody = { protocolVersion: 1, mutations: [sale, transfer, payment] };
    const pushRequest = await signedWorkerRequest(pair, deviceId, token, "/v1/sync/push", pushBody);
    const pushResponse = await worker.fetch(pushRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(pushResponse.status).toBe(200);
    const pushed = await pushResponse.json() as { results: Array<Record<string, unknown>> };
    expect(pushed.results.map(result => result.status)).toEqual(["APPLIED", "APPLIED", "APPLIED"]);
    expect(pushed.results[0]).toMatchObject({ entityId: sale.entityId, totalMga: 2000, remainingMga: 1800 });
    expect(await db.prepare("SELECT quantity FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 7 });
    expect(await db.prepare("SELECT quantity FROM business_stock WHERE store_id='A2' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 4 });
    expect(await db.prepare("SELECT current_debt_mga FROM business_customer_balances WHERE customer_id=?1")
      .bind(f.customerId).first()).toEqual({ current_debt_mga: 1300 });

    const replayRequest = await signedWorkerRequest(pair, deviceId, token, "/v1/sync/push", {
      protocolVersion: 1, mutations: [sale]
    });
    const replayResponse = await worker.fetch(replayRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(replayResponse.status).toBe(200);
    const replayBody = await replayResponse.json() as { results: Array<Record<string, unknown>> };
    expect(replayBody.results[0]).toMatchObject({ status: "APPLIED", replayed: true });

    const pullRequest = await signedWorkerRequest(pair, deviceId, token, "/v1/sync/pull", {
      afterCursor: 0, limit: 200
    });
    const pullResponse = await worker.fetch(pullRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(pullResponse.status).toBe(200);
    const pullBody = await pullResponse.json() as {
      events: Array<{ cursor: number; storeId: string; entityType: string; entityId: string; payload: Record<string, unknown> }>;
      highWatermark: number; nextCursor: number
    };
    const businessEvents = pullBody.events.filter(event =>
      [sale.entityId, transfer.entityId, payment.entityId].includes(event.entityId)
    );
    expect(businessEvents.filter(event => event.entityType === "SALE")).toHaveLength(1);
    expect(businessEvents.filter(event => event.entityType === "TRANSFER")).toHaveLength(2);
    expect(businessEvents.filter(event => event.entityType === "DEBT_PAYMENT")).toHaveLength(1);
    expect(new Set(businessEvents.map(event => event.storeId))).toEqual(new Set(["A1", "A2"]));
    expect(businessEvents.every(event => event.cursor > 0 && event.cursor <= pullBody.highWatermark)).toBe(true);

    const storePullRequest = await signedWorkerRequest(pair, deviceId, token, "/v1/sync/pull", {
      afterCursor: 0, limit: 200, storeId: "A1"
    });
    const storePullResponse = await worker.fetch(storePullRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(storePullResponse.status).toBe(200);
    const storePull = await storePullResponse.json() as { events: Array<{ storeId: string; entityId: string }> };
    expect(storePull.events.filter(event =>
      [sale.entityId, transfer.entityId, payment.entityId].includes(event.entityId)
    ).every(event => event.storeId === "A1")).toBe(true);
  });

  it("rejects a malformed business envelope before applying any earlier batch mutation", async () => {
    const f = await fixture();
    const validSale = saleMutation(f);
    const malformedTransfer = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "TRANSFER", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { productId: f.productId, fromStoreId: "A1", toStoreId: "A2", quantity: 1 },
      unexpectedField: true
    };
    const response = await syncPush(syncRequest("/v1/sync/push", {
      protocolVersion: 1, mutations: [validSale, malformedTransfer]
    }), { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "BUSINESS_MUTATION_ENVELOPE_INVALID" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_sales WHERE sale_id=?1")
      .bind(validSale.entityId).first()).toEqual({ n: 0 });
  });

  it("routes PRODUCT/CUSTOMER/STOCK writes through D1 and enforces pull/bootstrap role projections", async () => {
    const productId = uuid();
    const customerId = uuid();
    const mutations = [
      {
        mutationId: uuid(), idempotencyKey: uuid(), entityType: "PRODUCT", action: "UPSERT",
        entityId: productId, expectedVersion: 0,
        payload: { productCode: "SYNC-" + uuid().slice(0, 8), name: "Sync Product", category: "Test",
          purchasePriceMga: 500, sellingPriceMga: 900, isActive: true }
      },
      {
        mutationId: uuid(), idempotencyKey: uuid(), entityType: "CUSTOMER", action: "UPSERT",
        entityId: customerId, expectedVersion: 0,
        payload: { displayName: "Sync Customer", phone: "0340000000", address: "A1" }
      },
      {
        mutationId: uuid(), idempotencyKey: uuid(), entityType: "CUSTOMER_ACCOUNT", action: "UPSERT",
        entityId: customerId, expectedVersion: 0, storeId: "A1",
        payload: { creditLimitMga: 25000, status: "ACTIVE" }
      },
      {
        mutationId: uuid(), idempotencyKey: uuid(), entityType: "STOCK", action: "SET",
        entityId: productId, expectedVersion: 0, storeId: "A1",
        payload: { productId, quantity: 7 }
      }
    ];
    const pushed = await syncPush(syncRequest("/v1/sync/push", { protocolVersion: 1, mutations }), {
      DB: db, FANEVA_ENVIRONMENT: "staging"
    });
    expect(pushed.status).toBe(200);
    const pushBody = await pushed.json() as { results: Array<Record<string, unknown>> };
    expect(pushBody.results.map(row => row.status)).toEqual(["APPLIED", "APPLIED", "APPLIED", "APPLIED"]);
    expect(await db.prepare("SELECT quantity,version FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(productId).first()).toEqual({ quantity: 7, version: 1 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_events WHERE entity_id=?1")
      .bind(productId).first()).toEqual({ n: 6 });

    const pulled = await syncPull(syncRequest("/v1/sync/pull", { afterCursor: 0, limit: 200 }), {
      DB: db, FANEVA_ENVIRONMENT: "staging"
    });
    expect(pulled.status).toBe(200);
    const pullBody = await pulled.json() as { events: Array<{ storeId: string; entityType: string; payload: Record<string, unknown> }>; highWatermark: number };
    expect(pullBody.highWatermark).toBeGreaterThan(0);
    expect(pullBody.events.some(event => event.entityType === "PRODUCT" && event.storeId === "A2")).toBe(true);
    expect(pullBody.events.some(event => event.entityType === "CUSTOMER")).toBe(true);
    expect(pullBody.events.some(event => event.entityType === "STOCK" && event.storeId === "A1")).toBe(true);

    const bootstrapped = await syncBootstrap(syncRequest("/v1/sync/bootstrap", {}), {
      DB: db, FANEVA_ENVIRONMENT: "staging"
    });
    expect(bootstrapped.status).toBe(200);
    const bootstrapBody = await bootstrapped.json() as {
      cursor: number; storeIds: string[];
      snapshot: { products: Array<Record<string, unknown>>; customers: Array<Record<string, unknown>>; stocks: Array<Record<string, unknown>> }
    };
    expect(bootstrapBody.storeIds).toEqual(["A1", "A2"]);
    expect(bootstrapBody.snapshot.products.some(row => row.product_id === productId && row.purchase_price_mga === 500)).toBe(true);
    expect(bootstrapBody.snapshot.customers.some(row => row.customer_id === customerId)).toBe(true);
    expect(bootstrapBody.snapshot.stocks.some(row => row.store_id === "A1" && row.product_id === productId)).toBe(true);

    expect(bootstrapBody.snapshot.customers.every(row => ["A1","A2"].includes(String(row.store_id)))).toBe(true);
    const managerA2 = await fixture({role:"GERANT",stores:["A2"]});
    const managerA2Token = await registerSession(managerA2.session.principalId,managerA2.deviceId,["A2"]);
    const managerA2Pull = await syncPull(syncRequest("/v1/sync/pull", {afterCursor:0,limit:200}, {
      deviceId:managerA2.deviceId,token:managerA2Token
    }), {DB:db,FANEVA_ENVIRONMENT:"staging"});
    const managerA2Events = (await managerA2Pull.json() as {events:Array<{entityType:string;entityId:string}>}).events;
    expect(managerA2Events.some(event => event.entityId === customerId && (event.entityType === "CUSTOMER" || event.entityType === "CUSTOMER_ACCOUNT"))).toBe(false);
    expect(bootstrapBody.cursor).toBe(pullBody.highWatermark);

    const vendor = await fixture({ role: "VENDEUR", stores: ["A1"] });
    const vendorToken = await registerSession(vendor.session.principalId, vendor.deviceId, ["A1"]);
    const vendorAuth = { deviceId: vendor.deviceId, token: vendorToken };
    const vendorPull = await syncPull(syncRequest("/v1/sync/pull", { afterCursor: 0, limit: 200 }, vendorAuth), {
      DB: db, FANEVA_ENVIRONMENT: "staging"
    });
    expect(vendorPull.status).toBe(200);
    const vendorEvents = (await vendorPull.json() as { events: Array<{ entityType: string; payload: Record<string, unknown> }> }).events;
    expect(vendorEvents.some(event => event.entityType === "CUSTOMER" || event.entityType === "CUSTOMER_ACCOUNT" || event.entityType === "DEBT_PAYMENT")).toBe(false);
    const vendorProduct = vendorEvents.find(event => event.entityType === "PRODUCT" && event.payload.entityId === productId);
    expect(vendorProduct).toBeDefined();
    const nestedProduct = vendorProduct?.payload.payload as Record<string, unknown>;
    expect(nestedProduct).not.toHaveProperty("purchasePriceMga");

    const vendorBootstrap = await syncBootstrap(syncRequest("/v1/sync/bootstrap", {}, vendorAuth), {
      DB: db, FANEVA_ENVIRONMENT: "staging"
    });
    const vendorSnapshot = (await vendorBootstrap.json() as {
      snapshot: { products: Array<Record<string, unknown>>; customers: Array<Record<string, unknown>>; stocks: Array<Record<string, unknown>> }
    }).snapshot;
    expect(vendorSnapshot.customers).toHaveLength(0);
    const vendorProductRow = vendorSnapshot.products.find(row => row.product_id === productId);
    expect(vendorProductRow).toBeDefined();
    expect(vendorProductRow).not.toHaveProperty("purchase_price_mga");
    expect(vendorSnapshot.stocks.every(row => row.store_id === "A1")).toBe(true);

    const deniedCustomer = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "CUSTOMER", action: "UPSERT",
      entityId: uuid(), expectedVersion: 0,
      payload: { displayName: "Forbidden", creditLimitMga: 0 }
    };
    const vendorPush = await syncPush(syncRequest("/v1/sync/push", { protocolVersion: 1, mutations: [deniedCustomer] }, vendorAuth), {
      DB: db, FANEVA_ENVIRONMENT: "staging"
    });
    const vendorPushBody = await vendorPush.json() as { results: Array<Record<string, unknown>> };
    expect(vendorPushBody.results[0]).toMatchObject({ status: "REJECTED", error: "PERMISSION_DENIED" });

    const outsideScope = await syncPull(syncRequest("/v1/sync/pull", { afterCursor: 0, storeId: "A2" }, vendorAuth), {
      DB: db, FANEVA_ENVIRONMENT: "staging"
    });
    expect(outsideScope.status).toBe(403);
  });

  it("commits a server-priced CREDIT SALE, ledger, stock movement, event and idempotency ACK atomically", async () => {
    const f = await fixture();
    const mutation = saleMutation(f);
    const result = await applyBusinessSale({ DB: db }, f.session, mutation, now) as Record<string, unknown>;

    expect(result.status).toBe("APPLIED");
    expect(result.totalMga).toBe(2000);
    expect(result.remainingMga).toBe(1800);
    expect(await db.prepare("SELECT quantity,version FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 8, version: 2 });
    expect(await db.prepare("SELECT current_debt_mga FROM business_customer_balances WHERE customer_id=?1")
      .bind(f.customerId).first()).toEqual({ current_debt_mga: 1800 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_sale_lines WHERE sale_id=?1")
      .bind(mutation.entityId).first()).toEqual({ n: 1 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_stock_movements WHERE reference_id=?1")
      .bind(mutation.entityId).first()).toEqual({ n: 1 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_events WHERE entity_id=?1 AND entity_type='SALE'")
      .bind(mutation.entityId).first()).toEqual({ n: 1 });
    expect(await db.prepare("SELECT status FROM sync_mutations WHERE idempotency_key=?1")
      .bind(mutation.idempotencyKey).first()).toEqual({ status: "APPLIED" });

    const replay = await applyBusinessSale({ DB: db }, f.session, mutation, now + 1) as Record<string, unknown>;
    expect(replay.status).toBe("APPLIED");
    expect(replay.replayed).toBe(true);
    expect(await db.prepare("SELECT quantity FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 8 });

    const reused = await applyBusinessSale({ DB: db }, f.session, {
      ...mutation, payload: { ...mutation.payload, paidMga: 300 }
    }, now + 2) as Record<string, unknown>;
    expect(reused).toMatchObject({ status: "REJECTED", error: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("persists a rejected SALE outcome so retries cannot later change its result", async () => {
    const f = await fixture();
    const mutation = saleMutation(f, {
      payload: {
        ...saleMutation(f).payload,
        paidMga: 5000
      }
    });
    const first = await applyBusinessSale({ DB: db }, f.session, mutation, now) as Record<string, unknown>;
    expect(first).toMatchObject({ status: "REJECTED", error: "SALE_PAYMENT_INVALID" });
    expect(await db.prepare("SELECT status FROM sync_mutations WHERE idempotency_key=?1")
      .bind(mutation.idempotencyKey).first()).toEqual({ status: "REJECTED" });

    const replay = await applyBusinessSale({ DB: db }, f.session, mutation, now + 1) as Record<string, unknown>;
    expect(replay).toMatchObject({ status: "REJECTED", error: "SALE_PAYMENT_INVALID", replayed: true });
    expect(await db.prepare("SELECT quantity FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 10 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_sales WHERE sale_id=?1")
      .bind(mutation.entityId).first()).toEqual({ n: 0 });
  });

  it("persists SALE_CUSTOMER_REQUIRED so a retry cannot later alter the acknowledgement", async () => {
    const f = await fixture();
    const mutation = saleMutation(f, {
      payload: {
        saleNumber: "D1-SALE-MISSING-CUSTOMER-" + uuid(),
        saleType: "CREDIT",
        paidMga: 200,
        paymentMethod: "CASH",
        items: [{ productId: f.productId, quantity: 2 }]
      }
    });
    const first = await applyBusinessSale({ DB: db }, f.session, mutation, now) as Record<string, unknown>;
    expect(first).toMatchObject({ status: "REJECTED", error: "SALE_CUSTOMER_REQUIRED" });
    expect(await db.prepare("SELECT status FROM sync_mutations WHERE idempotency_key=?1")
      .bind(mutation.idempotencyKey).first()).toEqual({ status: "REJECTED" });
    const replay = await applyBusinessSale({ DB: db }, f.session, mutation, now + 1) as Record<string, unknown>;
    expect(replay).toMatchObject({ status: "REJECTED", error: "SALE_CUSTOMER_REQUIRED", replayed: true });
    expect(await db.prepare("SELECT quantity FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 10 });
  });

  it("serializes concurrent duplicate SALE pushes to one business effect", async () => {
    const f = await fixture();
    const mutation = saleMutation(f);
    const results = await Promise.all([
      applyBusinessSale({ DB: db }, f.session, mutation, now),
      applyBusinessSale({ DB: db }, f.session, mutation, now)
    ]) as Array<Record<string, unknown>>;

    expect(results.every(result => result.status === "APPLIED")).toBe(true);
    expect(results.some(result => result.replayed === true)).toBe(true);
    expect(await db.prepare("SELECT quantity FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 8 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_sales WHERE sale_id=?1")
      .bind(mutation.entityId).first()).toEqual({ n: 1 });
  });

  it("moves stock atomically across both stores and emits endpoint-scoped version projections", async () => {
    const f = await fixture();
    const mutation: BusinessMutationInput = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "TRANSFER", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { productId: f.productId, fromStoreId: "A1", toStoreId: "A2", quantity: 4, reason: "D1 test" }
    };
    const result = await applyBusinessTransfer({ DB: db }, f.session, mutation, now) as Record<string, unknown>;

    expect(result.status).toBe("APPLIED");
    expect(await db.prepare("SELECT quantity,version FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 6, version: 2 });
    expect(await db.prepare("SELECT quantity,version FROM business_stock WHERE store_id='A2' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 7, version: 5 });

    const events = await db.prepare("SELECT store_id,payload_json FROM sync_events WHERE entity_id=?1 AND entity_type='TRANSFER' ORDER BY cursor")
      .bind(mutation.entityId).all<{ store_id: string; payload_json: string }>();
    expect(events.results).toHaveLength(2);
    const source = JSON.parse(events.results[0].payload_json) as Record<string, unknown>;
    const destination = JSON.parse(events.results[1].payload_json) as Record<string, unknown>;
    expect(events.results[0].store_id).toBe("A1");
    expect(source).toMatchObject({ fromQuantity: 6, fromVersion: 2 });
    expect(source).not.toHaveProperty("toQuantity");
    expect(events.results[1].store_id).toBe("A2");
    expect(destination).toMatchObject({ toQuantity: 7, toVersion: 5 });
    expect(destination).not.toHaveProperty("fromQuantity");
  });

  it("rejects a transfer unless both endpoint stores are authorized", async () => {
    const f = await fixture({ role: "GERANT", stores: ["A1"] });
    const mutation: BusinessMutationInput = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "TRANSFER", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { productId: f.productId, fromStoreId: "A1", toStoreId: "A2", quantity: 1 }
    };
    const result = await applyBusinessTransfer({ DB: db }, f.session, mutation, now) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "REJECTED", error: "STORE_ACCESS_DENIED" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_transfers WHERE transfer_id=?1")
      .bind(mutation.entityId).first()).toEqual({ n: 0 });
  });

  it("allows only ADMIN to create or update a customer-store credit account", async () => {
    const admin = await fixture();
    const mutation = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "CUSTOMER_ACCOUNT", action: "UPSERT",
      entityId: admin.customerId, expectedVersion: 1, storeId: "A1",
      payload: { creditLimitMga: 90000, status: "ACTIVE" }
    };
    const applied = await syncPush(syncRequest("/v1/sync/push", {protocolVersion:1,mutations:[mutation]}), {
      DB: db, FANEVA_ENVIRONMENT: "staging"
    });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({results:[{status:"APPLIED"}]});
    expect(await db.prepare("SELECT credit_limit_mga FROM business_customer_store_accounts WHERE customer_id=?1 AND store_id='A1'")
      .bind(admin.customerId).first()).toEqual({credit_limit_mga:90000});
    const staleCreate = await syncPush(syncRequest("/v1/sync/push", {
      protocolVersion:1,mutations:[{...mutation,mutationId:uuid(),idempotencyKey:uuid(),expectedVersion:0,
        payload:{creditLimitMga:80000,status:"ACTIVE"}}]
    }), {DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(await staleCreate.json()).toMatchObject({results:[{status:"CONFLICT",serverVersion:2}]});

    const manager = await fixture({role:"GERANT",stores:["A1"]});
    const managerToken = await registerSession(manager.session.principalId,manager.deviceId,["A1"]);
    const denied = await syncPush(syncRequest("/v1/sync/push", {
      protocolVersion:1,mutations:[{...mutation,mutationId:uuid(),idempotencyKey:uuid(),expectedVersion:1,
        payload:{creditLimitMga:1}}]
    },{deviceId:manager.deviceId,token:managerToken}), {DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(await denied.json()).toMatchObject({results:[{status:"REJECTED",error:"PERMISSION_DENIED"}]});
    expect(await db.prepare("SELECT credit_limit_mga FROM business_customer_store_accounts WHERE customer_id=?1 AND store_id='A1'")
      .bind(admin.customerId).first()).toEqual({credit_limit_mga:90000});
  });

  it("atomically aborts a credit sale when the in-batch credit guard detects a concurrent limit overrun", async () => {
    const f = await fixture();
    await db.prepare("UPDATE business_customer_store_accounts SET credit_limit_mga=2500 WHERE customer_id=?1 AND store_id='A1'")
      .bind(f.customerId).run();
    const mutation = saleMutation(f);

    // Simulate another committed credit sale after this request's preflight
    // balance read but immediately before its D1 batch begins.
    const racingDb = {
      prepare: db.prepare.bind(db),
      batch: async (statements: D1PreparedStatement[]) => {
        await db.prepare(`INSERT INTO business_customer_ledger
          (ledger_entry_id,customer_id,entry_type,delta_mga,actor_principal_id,created_at,store_id)
          VALUES(?1,?2,'CREDIT_SALE',1000,?3,?4,'A1')`)
          .bind(uuid(), f.customerId, f.session.principalId, now).run();
        return db.batch(statements);
      }
    } as unknown as D1Database;

    // Preflight sees 0 + 1,800 <= 2,500. The batch guard sees the
    // concurrently committed 1,000 + 1,800 > 2,500 and must fail its CHECK.
    await expect(applyBusinessSale({ DB: racingDb }, f.session, mutation, now))
      .rejects.toThrow("SALE_D1_BATCH_FAILED");

    expect(await db.prepare("SELECT quantity,version FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 10, version: 1 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_sales WHERE sale_id=?1")
      .bind(mutation.entityId).first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_customer_ledger WHERE customer_id=?1 AND store_id='A1'")
      .bind(f.customerId).first()).toEqual({ n: 1 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_customer_ledger WHERE customer_id=?1 AND delta_mga=-1")
      .bind(f.customerId).first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_stock_movements WHERE reference_id=?1")
      .bind(mutation.entityId).first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_events WHERE entity_id=?1 AND entity_type='SALE'")
      .bind(mutation.entityId).first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_mutations WHERE idempotency_key=?1")
      .bind(mutation.idempotencyKey).first()).toEqual({ n: 0 });
  });
  it("isolates the same customer's credit limit and debt between A1 and A2", async () => {
    const f = await fixture();
    await db.prepare("UPDATE business_customer_store_accounts SET credit_limit_mga=3000 WHERE customer_id=?1 AND store_id='A1'")
      .bind(f.customerId).run();
    await db.prepare(`INSERT INTO business_customer_ledger
      (ledger_entry_id,customer_id,entry_type,delta_mga,actor_principal_id,created_at,store_id)
      VALUES(?1,?2,'CREDIT_SALE',2000,?3,?4,'A1')`)
      .bind(uuid(),f.customerId,f.session.principalId,now).run();

    const a1 = saleMutation(f);
    const a1Result = await applyBusinessSale({DB:db},f.session,a1,now) as Record<string,unknown>;
    expect(a1Result).toMatchObject({status:"REJECTED",error:"CREDIT_LIMIT_EXCEEDED"});

    const a2 = saleMutation(f,{
      entityId:uuid(),idempotencyKey:uuid(),storeId:"A2",
      payload:{...saleMutation(f).payload,saleNumber:"D1-A2-"+uuid(),paidMga:0}
    });
    const a2Result = await applyBusinessSale({DB:db},f.session,a2,now) as Record<string,unknown>;
    expect(a2Result.status).toBe("APPLIED");
    expect(await db.prepare("SELECT COALESCE(SUM(delta_mga),0) AS debt FROM business_customer_ledger WHERE customer_id=?1 AND store_id='A1'")
      .bind(f.customerId).first()).toEqual({debt:2000});
    expect(await db.prepare("SELECT COALESCE(SUM(delta_mga),0) AS debt FROM business_customer_ledger WHERE customer_id=?1 AND store_id='A2'")
      .bind(f.customerId).first()).toEqual({debt:2000});

    const payment: BusinessMutationInput = {
      mutationId:uuid(),idempotencyKey:uuid(),entityType:"DEBT_PAYMENT",action:"CREATE",
      entityId:uuid(),expectedVersion:0,storeId:"A1",
      payload:{customerId:f.customerId,amountMga:500,paymentMethod:"CASH"}
    };
    const paid = await applyBusinessDebtPayment({DB:db},f.session,payment,now) as Record<string,unknown>;
    expect(paid.status).toBe("APPLIED");
    expect(await db.prepare("SELECT COALESCE(SUM(delta_mga),0) AS debt FROM business_customer_ledger WHERE customer_id=?1 AND store_id='A1'")
      .bind(f.customerId).first()).toEqual({debt:1500});
    expect(await db.prepare("SELECT COALESCE(SUM(delta_mga),0) AS debt FROM business_customer_ledger WHERE customer_id=?1 AND store_id='A2'")
      .bind(f.customerId).first()).toEqual({debt:2000});
  });

  it("allows ADMIN debt payment and rejects GERANT/VENDEUR under admin_only policy", async () => {
    const admin = await fixture();
    await db.prepare(`INSERT INTO business_customer_ledger
      (ledger_entry_id,customer_id,entry_type,delta_mga,actor_principal_id,created_at,store_id)
      VALUES(?1,?2,'CREDIT_SALE',1000,?3,?4,'A1')`)
      .bind(uuid(), admin.customerId, admin.session.principalId, now).run();
    const payment: BusinessMutationInput = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "DEBT_PAYMENT", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { customerId: admin.customerId, amountMga: 600, paymentMethod: "MVOLA", note: "D1 payment" }
    };
    const applied = await applyBusinessDebtPayment({ DB: db }, admin.session, payment, now) as Record<string, unknown>;
    expect(applied.status).toBe("APPLIED");
    expect(await db.prepare("SELECT current_debt_mga FROM business_customer_balances WHERE customer_id=?1")
      .bind(admin.customerId).first()).toEqual({ current_debt_mga: 400 });

    for (const role of ["GERANT", "VENDEUR"] as const) {
      const f = await fixture({ role });
      const denied = await applyBusinessDebtPayment({ DB: db }, f.session, {
        ...payment, entityId: uuid(), idempotencyKey: uuid(),
        payload: { customerId: f.customerId, amountMga: 1, paymentMethod: "CASH" }
      }, now) as Record<string, unknown>;
      expect(denied).toMatchObject({ status: "REJECTED", error: "PERMISSION_DENIED" });
    }
  });

  it("keeps unexpected D1 batch failures retryable instead of persisting terminal CONFLICT rows", async () => {
    const f = await fixture();
    const sale = saleMutation(f);
    const transfer: BusinessMutationInput = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "TRANSFER", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { productId: f.productId, fromStoreId: "A1", toStoreId: "A2", quantity: 1 }
    };
    await db.prepare(`INSERT INTO business_customer_ledger
      (ledger_entry_id,customer_id,entry_type,delta_mga,actor_principal_id,created_at,store_id)
      VALUES(?1,?2,'CREDIT_SALE',1000,?3,?4,'A1')`)
      .bind(uuid(), f.customerId, f.session.principalId, now).run();
    const payment: BusinessMutationInput = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "DEBT_PAYMENT", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { customerId: f.customerId, amountMga: 100, paymentMethod: "CASH" }
    };
    const genericProductId = uuid();
    const genericIdempotencyKey = uuid();
    const genericMutation = {
      mutationId: uuid(), idempotencyKey: genericIdempotencyKey, entityType: "PRODUCT", action: "UPSERT",
      entityId: genericProductId, expectedVersion: 0,
      payload: { productCode: "FAIL-" + uuid().slice(0, 8), name: "Retryable", purchasePriceMga: 1, sellingPriceMga: 2 }
    };
    const triggers = [
      { name: "fail_sale_" + uuid().replace(/-/g, ""), sql: `CREATE TRIGGER fail_sale BEFORE INSERT ON business_sales WHEN NEW.sale_id='${sale.entityId}' BEGIN SELECT RAISE(ABORT,'forced D1 failure'); END` },
      { name: "fail_transfer_" + uuid().replace(/-/g, ""), sql: `CREATE TRIGGER fail_transfer BEFORE INSERT ON business_transfers WHEN NEW.transfer_id='${transfer.entityId}' BEGIN SELECT RAISE(ABORT,'forced D1 failure'); END` },
      { name: "fail_payment_" + uuid().replace(/-/g, ""), sql: `CREATE TRIGGER fail_payment BEFORE INSERT ON business_debt_payments WHEN NEW.payment_id='${payment.entityId}' BEGIN SELECT RAISE(ABORT,'forced D1 failure'); END` },
      { name: "fail_product_" + uuid().replace(/-/g, ""), sql: `CREATE TRIGGER fail_product BEFORE INSERT ON business_products WHEN NEW.product_id='${genericProductId}' BEGIN SELECT RAISE(ABORT,'forced D1 failure'); END` }
    ];
    try {
      for (const trigger of triggers) await db.prepare(trigger.sql.replace(/CREATE TRIGGER [^ ]+/, "CREATE TRIGGER " + trigger.name)).run();

      await expect(applyBusinessSale({ DB: db }, f.session, sale, now)).rejects.toThrow("SALE_D1_BATCH_FAILED");
      await expect(applyBusinessTransfer({ DB: db }, f.session, transfer, now)).rejects.toThrow("TRANSFER_D1_BATCH_FAILED");
      await expect(applyBusinessDebtPayment({ DB: db }, f.session, payment, now)).rejects.toThrow("DEBT_PAYMENT_D1_BATCH_FAILED");
      await expect(syncPush(syncRequest("/v1/sync/push", { protocolVersion: 1, mutations: [genericMutation] }), {
        DB: db, FANEVA_ENVIRONMENT: "staging"
      })).rejects.toThrow();

      for (const key of [sale.idempotencyKey, transfer.idempotencyKey, payment.idempotencyKey, genericIdempotencyKey]) {
        expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_mutations WHERE idempotency_key=?1")
          .bind(key).first()).toEqual({ n: 0 });
      }
      expect(await db.prepare("SELECT quantity FROM business_stock WHERE store_id='A1' AND product_id=?1")
        .bind(f.productId).first()).toEqual({ quantity: 10 });
    } finally {
      for (const trigger of triggers) await db.prepare("DROP TRIGGER IF EXISTS " + trigger.name).run();
    }
  });

  it("prevents concurrent debt payments from overpaying the authoritative ledger", async () => {
    const f = await fixture();
    await db.prepare(`INSERT INTO business_customer_ledger
      (ledger_entry_id,customer_id,entry_type,delta_mga,actor_principal_id,created_at,store_id)
      VALUES(?1,?2,'CREDIT_SALE',1000,?3,?4,'A1')`)
      .bind(uuid(), f.customerId, f.session.principalId, now).run();
    const payment = (amountMga: number): BusinessMutationInput => ({
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "DEBT_PAYMENT", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { customerId: f.customerId, amountMga, paymentMethod: "CASH" }
    });
    const results = await Promise.all([
      applyBusinessDebtPayment({ DB: db }, f.session, payment(700), now),
      applyBusinessDebtPayment({ DB: db }, f.session, payment(500), now)
    ]) as Array<Record<string, unknown>>;

    expect(results.filter(result => result.status === "APPLIED")).toHaveLength(1);
    expect(results.filter(result => result.status === "REJECTED" && result.error === "OVERPAYMENT_REJECTED")).toHaveLength(1);
    expect(await db.prepare("SELECT current_debt_mga FROM business_customer_balances WHERE customer_id=?1")
      .bind(f.customerId).first()).toEqual({ current_debt_mga: 300 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_debt_payments WHERE customer_id=?1")
      .bind(f.customerId).first()).toEqual({ n: 1 });
  });

  it("rejects a valid device signature with an unknown Bearer session before any business mutation", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    );
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const deviceId = "dev_" + await sha256Hex(spki);
    await db.prepare(`INSERT INTO device_registry
      (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at)
      VALUES(?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3)`)
      .bind(deviceId, base64Url(spki), now).run();

    const unknownToken = uuid().replace(/-/g, "").padEnd(43, "Z").slice(0, 43);
    const productId = uuid();
    const mutation = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "PRODUCT", action: "UPSERT",
      entityId: productId, expectedVersion: 0,
      payload: { productCode: "NOSESSION-" + uuid().slice(0, 8), name: "Must Not Persist",
        purchasePriceMga: 100, sellingPriceMga: 200, isActive: true }
    };
    const body = { protocolVersion: 1, mutations: [mutation] };
    const request = await signedWorkerRequest(pair, deviceId, unknownToken, "/v1/sync/push", body);
    const response = await worker.fetch(request, { DB: db, FANEVA_ENVIRONMENT: "staging" });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "SESSION_INVALID" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_products WHERE product_id=?1")
      .bind(productId).first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_mutations WHERE idempotency_key=?1")
      .bind(mutation.idempotencyKey).first()).toEqual({ n: 0 });
  });

  it("rejects an expired Bearer session before any business mutation", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    );
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const deviceId = "dev_" + await sha256Hex(spki);
    await db.prepare(`INSERT INTO device_registry
      (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at)
      VALUES(?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3)`)
      .bind(deviceId, base64Url(spki), now).run();
    const token = await registerSession(sharedAdmin.principalId, deviceId, []);
    const digest = await sha256Hex(new TextEncoder().encode(token));
    await db.prepare("UPDATE auth_sessions SET expires_at=?1 WHERE token_sha256_hex=?2")
      .bind(now - 1, digest).run();

    const productId = uuid();
    const mutation = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "PRODUCT", action: "UPSERT",
      entityId: productId, expectedVersion: 0,
      payload: { productCode: "EXPIRED-" + uuid().slice(0, 8), name: "Must Not Persist",
        purchasePriceMga: 100, sellingPriceMga: 200, isActive: true }
    };
    const request = await signedWorkerRequest(
      pair, deviceId, token, "/v1/sync/push", { protocolVersion: 1, mutations: [mutation] }
    );
    const response = await worker.fetch(request, { DB: db, FANEVA_ENVIRONMENT: "staging" });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "SESSION_INVALID" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_products WHERE product_id=?1")
      .bind(productId).first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM sync_mutations WHERE idempotency_key=?1")
      .bind(mutation.idempotencyKey).first()).toEqual({ n: 0 });
  });

  it("rejects a device identity changed after signing and leaves business data untouched", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    );
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const deviceId = "dev_" + await sha256Hex(spki);
    await db.prepare(`INSERT INTO device_registry
      (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at)
      VALUES(?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3)`)
      .bind(deviceId, base64Url(spki), now).run();
    // No additional store grants: sharedAdmin already owns A1/A2 grants in this fixture.
    const token = await registerSession(sharedAdmin.principalId, deviceId, []);
    const productId = uuid();
    const body = {
      protocolVersion: 1,
      mutations: [{
        mutationId: uuid(), idempotencyKey: uuid(), entityType: "PRODUCT", action: "UPSERT",
        entityId: productId, expectedVersion: 0,
        payload: { productCode: "DEVICE-MISMATCH-" + uuid().slice(0, 8), name: "Must Not Persist",
          purchasePriceMga: 100, sellingPriceMga: 200, isActive: true }
      }]
    };
    const signed = await signedWorkerRequest(pair, deviceId, token, "/v1/sync/push", body);
    const headers = new Headers(signed.headers);
    headers.set("X-Faneva-Device-Id", "dev_" + "b".repeat(64));
    const tampered = new Request(signed, { headers });
    const response = await worker.fetch(tampered, { DB: db, FANEVA_ENVIRONMENT: "staging" });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "DEVICE_NOT_ACTIVE" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_products WHERE product_id=?1")
      .bind(productId).first()).toEqual({ n: 0 });
  });


  it("covers S01-S08: each valid store-grant combination is enforced by the live Worker session lookup", async () => {
    const scenarios: Array<{ id: string; grants: string[] }> = [
      { id: "S01", grants: ["A1"] },
      { id: "S02", grants: ["A2"] },
      { id: "S03", grants: ["A3"] },
      { id: "S04", grants: ["A4"] },
      { id: "S05", grants: ["A5"] },
      { id: "S06", grants: ["A1", "A2"] },
      { id: "S07", grants: ["A1", "A3", "A5"] },
      { id: "S08", grants: ["A1", "A2", "A3", "A4", "A5"] }
    ];
    const validStores = ["A1", "A2", "A3", "A4", "A5"];
    for (const scenario of scenarios) {
      const principal = await fixture({ role: "GERANT", stores: scenario.grants });
      const token = await registerSession(principal.session.principalId, principal.deviceId, scenario.grants);
      for (const storeId of validStores) {
        const response = await syncPull(syncRequest("/v1/sync/pull", {
          afterCursor: 0, limit: 1, storeId
        }, { deviceId: principal.deviceId, token }), {
          DB: db, FANEVA_ENVIRONMENT: "staging"
        });
        const shouldAllow = scenario.grants.includes(storeId);
        expect(response.status, scenario.id + " store " + storeId)
          .toBe(shouldAllow ? 200 : 403);
      }
    }
  });

  it("covers S01-S08 write authorization for store-scoped STOCK mutations", async () => {
    const scenarios: Array<{ id: string; grants: string[] }> = [
      { id: "S01", grants: ["A1"] },
      { id: "S02", grants: ["A2"] },
      { id: "S03", grants: ["A3"] },
      { id: "S04", grants: ["A4"] },
      { id: "S05", grants: ["A5"] },
      { id: "S06", grants: ["A1", "A2"] },
      { id: "S07", grants: ["A1", "A3", "A5"] },
      { id: "S08", grants: ["A1", "A2", "A3", "A4", "A5"] }
    ];
    const validStores = ["A1", "A2", "A3", "A4", "A5"];
    for (const scenario of scenarios) {
      const principal = await fixture({ role: "GERANT", stores: scenario.grants });
      const token = await registerSession(principal.session.principalId, principal.deviceId, scenario.grants);
      for (const storeId of validStores) {
        const existingVersion = storeId === "A1" ? 1 : storeId === "A2" ? 4 : 0;
        const mutation = {
          mutationId: uuid(), idempotencyKey: uuid(), entityType: "STOCK", action: "SET",
          entityId: principal.productId, expectedVersion: existingVersion, storeId,
          payload: { productId: principal.productId, quantity: 20 }
        };
        const response = await syncPush(syncRequest("/v1/sync/push", {
          protocolVersion: 1, mutations: [mutation]
        }, { deviceId: principal.deviceId, token }), {
          DB: db, FANEVA_ENVIRONMENT: "staging"
        });
        expect(response.status, scenario.id + " write HTTP store " + storeId).toBe(200);
        const body = await response.json() as { results: Array<Record<string, unknown>> };
        if (scenario.grants.includes(storeId)) {
          expect(body.results[0], scenario.id + " write allowed " + storeId)
            .toMatchObject({ status: "APPLIED", version: existingVersion + 1 });
          expect(await db.prepare("SELECT quantity,version FROM business_stock WHERE store_id=?1 AND product_id=?2")
            .bind(storeId, principal.productId).first())
            .toEqual({ quantity: 20, version: existingVersion + 1 });
        } else {
          expect(body.results[0], scenario.id + " write denied " + storeId)
            .toMatchObject({ status: "REJECTED", error: "STORE_ACCESS_DENIED" });
          const persisted = await db.prepare("SELECT quantity,version FROM business_stock WHERE store_id=?1 AND product_id=?2")
            .bind(storeId, principal.productId).first();
          if (existingVersion === 0) expect(persisted).toBeNull();
          else expect(persisted).not.toEqual({ quantity: 20, version: existingVersion + 1 });
        }
      }
    }
  });

  it("covers S09: a session with no store grants fails closed", async () => {
    const principal = await fixture({ role: "GERANT", stores: [] });
    const token = await registerSession(principal.session.principalId, principal.deviceId, []);
    const response = await syncPull(syncRequest("/v1/sync/pull", {
      afterCursor: 0, limit: 10
    }, { deviceId: principal.deviceId, token }), {
      DB: db, FANEVA_ENVIRONMENT: "staging"
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "STORE_SCOPE_INVALID" });
  });

  it("covers S10: the database rejects an invalid A6 store grant", async () => {
    const principal = await fixture({ role: "GERANT", stores: [] });
    await expect(db.prepare(`INSERT INTO auth_store_grants
      (principal_id,store_id,granted_at,granted_by_principal_id)
      VALUES(?1,'A6',?2,?1)`).bind(principal.session.principalId, now).run()).rejects.toThrow();
  });

  it("covers S15: revoking one store grant immediately removes that store from an existing session scope", async () => {
    const principal = await fixture({ role: "GERANT", stores: ["A1", "A2"] });
    const token = await registerSession(principal.session.principalId, principal.deviceId, ["A1", "A2"]);
    const auth = { deviceId: principal.deviceId, token };
    const before = await syncPull(syncRequest("/v1/sync/pull", {
      afterCursor: 0, limit: 10, storeId: "A1"
    }, auth), { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(before.status).toBe(200);

    await db.prepare("DELETE FROM auth_store_grants WHERE principal_id=?1 AND store_id='A1'")
      .bind(principal.session.principalId).run();

    const revokedStore = await syncPull(syncRequest("/v1/sync/pull", {
      afterCursor: 0, limit: 10, storeId: "A1"
    }, auth), { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(revokedStore.status).toBe(403);
    const retainedStore = await syncPull(syncRequest("/v1/sync/pull", {
      afterCursor: 0, limit: 10, storeId: "A2"
    }, auth), { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(retainedStore.status).toBe(200);
  });


  it("covers generic sync replay and optimistic conflicts for PRODUCT, CUSTOMER, CUSTOMER_ACCOUNT and STOCK", async () => {
    const admin = await fixture();
    const auth = { deviceId: admin.deviceId, token: sharedAdmin.token };
    const productKey = uuid();
    const productMutation = {
      mutationId: uuid(), idempotencyKey: productKey, entityType: "PRODUCT", action: "UPSERT",
      entityId: admin.productId, expectedVersion: 1,
      payload: { productCode: "REPLAY-" + uuid().slice(0, 8), name: "Versioned Product",
        category: "Test", purchasePriceMga: 110, sellingPriceMga: 1200, isActive: true }
    };
    const push = async (mutation: Record<string, unknown>) => syncPush(
      syncRequest("/v1/sync/push", { protocolVersion: 1, mutations: [mutation] }, auth),
      { DB: db, FANEVA_ENVIRONMENT: "staging" }
    );
    const first = await push(productMutation);
    expect(await first.json()).toMatchObject({ results: [{ status: "APPLIED", version: 2 }] });
    const replay = await push(productMutation);
    expect(await replay.json()).toMatchObject({ results: [{ status: "APPLIED", replayed: true }] });
    const reused = await push({
      ...productMutation,
      payload: { ...productMutation.payload, name: "Changed payload" }
    });
    expect(await reused.json()).toMatchObject({ results: [{ status: "REJECTED", error: "IDEMPOTENCY_KEY_REUSED" }] });
    const staleProduct = await push({
      ...productMutation, mutationId: uuid(), idempotencyKey: uuid(),
      payload: { ...productMutation.payload, name: "Stale Product" }
    });
    expect(await staleProduct.json()).toMatchObject({ results: [{ status: "CONFLICT", error: "VERSION_CONFLICT", serverVersion: 2 }] });

    const customerMutation = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "CUSTOMER", action: "UPSERT",
      entityId: admin.customerId, expectedVersion: 1,
      payload: { displayName: "Updated Customer", phone: "0340000001", address: "A1" }
    };
    const customerApplied = await push(customerMutation);
    expect(await customerApplied.json()).toMatchObject({ results: [{ status: "APPLIED", version: 2 }] });
    expect(await (await push(customerMutation)).json())
      .toMatchObject({ results: [{ status: "APPLIED", replayed: true }] });
    const customerChanged = await push({
      ...customerMutation, payload: { ...customerMutation.payload, displayName: "Changed customer payload" }
    });
    expect(await customerChanged.json())
      .toMatchObject({ results: [{ status: "REJECTED", error: "IDEMPOTENCY_KEY_REUSED" }] });
    const customerStale = await push({
      ...customerMutation, mutationId: uuid(), idempotencyKey: uuid(),
      payload: { ...customerMutation.payload, displayName: "Stale Customer" }
    });
    expect(await customerStale.json()).toMatchObject({ results: [{ status: "CONFLICT", error: "VERSION_CONFLICT", serverVersion: 2 }] });

    const accountMutation = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "CUSTOMER_ACCOUNT", action: "UPSERT",
      entityId: admin.customerId, expectedVersion: 1, storeId: "A1",
      payload: { creditLimitMga: 90000, status: "ACTIVE" }
    };
    const accountApplied = await push(accountMutation);
    expect(await accountApplied.json()).toMatchObject({ results: [{ status: "APPLIED", version: 2 }] });
    expect(await (await push(accountMutation)).json())
      .toMatchObject({ results: [{ status: "APPLIED", replayed: true }] });
    const accountChanged = await push({
      ...accountMutation, payload: { ...accountMutation.payload, creditLimitMga: 91000 }
    });
    expect(await accountChanged.json())
      .toMatchObject({ results: [{ status: "REJECTED", error: "IDEMPOTENCY_KEY_REUSED" }] });
    const accountStale = await push({
      ...accountMutation, mutationId: uuid(), idempotencyKey: uuid(), expectedVersion: 1,
      payload: { creditLimitMga: 80000, status: "ACTIVE" }
    });
    expect(await accountStale.json()).toMatchObject({ results: [{ status: "CONFLICT", error: "VERSION_CONFLICT", serverVersion: 2 }] });

    const stockMutation = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "STOCK", action: "SET",
      entityId: admin.productId, expectedVersion: 1, storeId: "A1",
      payload: { productId: admin.productId, quantity: 9 }
    };
    const stockApplied = await push(stockMutation);
    expect(await stockApplied.json()).toMatchObject({ results: [{ status: "APPLIED", version: 2 }] });
    expect(await (await push(stockMutation)).json())
      .toMatchObject({ results: [{ status: "APPLIED", replayed: true }] });
    const stockChanged = await push({
      ...stockMutation, payload: { ...stockMutation.payload, quantity: 10 }
    });
    expect(await stockChanged.json())
      .toMatchObject({ results: [{ status: "REJECTED", error: "IDEMPOTENCY_KEY_REUSED" }] });
    const stockStale = await push({
      ...stockMutation, mutationId: uuid(), idempotencyKey: uuid(),
      payload: { productId: admin.productId, quantity: 8 }
    });
    expect(await stockStale.json()).toMatchObject({ results: [{ status: "CONFLICT", error: "VERSION_CONFLICT" }] });
    expect(await db.prepare("SELECT quantity,version FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(admin.productId).first()).toEqual({ quantity: 9, version: 2 });
  });

  it("covers TRANSFER and DEBT_PAYMENT replay, changed-payload rejection and single business effects", async () => {
    const f = await fixture();
    const transfer: BusinessMutationInput = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "TRANSFER", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { productId: f.productId, fromStoreId: "A1", toStoreId: "A2", quantity: 2, reason: "replay coverage" }
    };
    const firstTransfer = await applyBusinessTransfer({ DB: db }, f.session, transfer, now) as Record<string, unknown>;
    expect(firstTransfer.status).toBe("APPLIED");
    expect((await applyBusinessTransfer({ DB: db }, f.session, transfer, now + 1) as Record<string, unknown>))
      .toMatchObject({ status: "APPLIED", replayed: true });
    const changedTransfer = await applyBusinessTransfer({ DB: db }, f.session, {
      ...transfer, payload: { ...transfer.payload, quantity: 3 }
    }, now + 2) as Record<string, unknown>;
    expect(changedTransfer).toMatchObject({ status: "REJECTED", error: "IDEMPOTENCY_KEY_REUSED" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_transfers WHERE transfer_id=?1")
      .bind(transfer.entityId).first()).toEqual({ n: 1 });
    expect(await db.prepare("SELECT quantity FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 8 });

    await db.prepare(`INSERT INTO business_customer_ledger
      (ledger_entry_id,customer_id,entry_type,delta_mga,actor_principal_id,created_at,store_id)
      VALUES(?1,?2,'CREDIT_SALE',500,?3,?4,'A1')`)
      .bind(uuid(), f.customerId, f.session.principalId, now).run();
    const payment: BusinessMutationInput = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "DEBT_PAYMENT", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { customerId: f.customerId, amountMga: 100, paymentMethod: "CASH", note: "replay coverage" }
    };
    const firstPayment = await applyBusinessDebtPayment({ DB: db }, f.session, payment, now) as Record<string, unknown>;
    expect(firstPayment.status).toBe("APPLIED");
    expect((await applyBusinessDebtPayment({ DB: db }, f.session, payment, now + 1) as Record<string, unknown>))
      .toMatchObject({ status: "APPLIED", replayed: true });
    const changedPayment = await applyBusinessDebtPayment({ DB: db }, f.session, {
      ...payment, payload: { ...payment.payload, amountMga: 150 }
    }, now + 2) as Record<string, unknown>;
    expect(changedPayment).toMatchObject({ status: "REJECTED", error: "IDEMPOTENCY_KEY_REUSED" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_debt_payments WHERE payment_id=?1")
      .bind(payment.entityId).first()).toEqual({ n: 1 });
    expect(await db.prepare("SELECT COALESCE(SUM(delta_mga),0) AS debt FROM business_customer_ledger WHERE customer_id=?1 AND store_id='A1'")
      .bind(f.customerId).first()).toEqual({ debt: 400 });
  });


  it("covers S13: an A2-only principal cannot initiate a transfer from ungranted A1", async () => {
    const f = await fixture({ role: "GERANT", stores: ["A2"] });
    const mutation: BusinessMutationInput = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "TRANSFER", action: "CREATE",
      entityId: uuid(), expectedVersion: 0, storeId: "A1",
      payload: { productId: f.productId, fromStoreId: "A1", toStoreId: "A2", quantity: 1, reason: "S13 source grant check" }
    };
    const result = await applyBusinessTransfer({ DB: db }, f.session, mutation, now) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "REJECTED", error: "STORE_ACCESS_DENIED" });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_transfers WHERE transfer_id=?1")
      .bind(mutation.entityId).first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT quantity FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(f.productId).first()).toEqual({ quantity: 10 });
  });


  it("fans out global PRODUCT and CUSTOMER events to every store while Pull enforces store grants", async () => {
    const productId = uuid();
    const customerId = uuid();
    const pushAuth = { deviceId: sharedAdmin.deviceId, token: sharedAdmin.token };
    const productMutation = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "PRODUCT", action: "UPSERT",
      entityId: productId, expectedVersion: 0,
      payload: { productCode: "GLOBAL-" + uuid().slice(0, 8), name: "Global Catalog Product",
        category: "Global", purchasePriceMga: 250, sellingPriceMga: 500, isActive: true }
    };
    const customerMutation = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "CUSTOMER", action: "UPSERT",
      entityId: customerId, expectedVersion: 0,
      payload: { displayName: "Global Customer", phone: "0340000099", address: "Global" }
    };
    const pushed = await syncPush(syncRequest("/v1/sync/push", {
      protocolVersion: 1, mutations: [productMutation, customerMutation]
    }, pushAuth), { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(pushed.status).toBe(200);
    expect(await pushed.json()).toMatchObject({
      results: [{ status: "APPLIED", entityId: productId }, { status: "APPLIED", entityId: customerId }]
    });

    const allStoreEvents = await db.prepare(`SELECT entity_type,store_id FROM sync_events
      WHERE entity_id IN (?1,?2) ORDER BY entity_type,store_id`)
      .bind(productId, customerId).all<{ entity_type: string; store_id: string }>();
    expect(allStoreEvents.results?.filter(row => row.entity_type === "PRODUCT").map(row => row.store_id))
      .toEqual(["A1", "A2", "A3", "A4", "A5"]);
    expect(allStoreEvents.results?.filter(row => row.entity_type === "CUSTOMER").map(row => row.store_id))
      .toEqual(["A1", "A2", "A3", "A4", "A5"]);

    // A3 account assignment makes this global customer visible to an A3 manager.
    await db.prepare(`INSERT INTO business_customer_store_accounts
      (customer_id,store_id,credit_limit_mga,status,version,created_at,updated_at)
      VALUES(?1,'A3',0,'ACTIVE',1,?2,?2)`).bind(customerId, now).run();
    const manager = await fixture({ role: "GERANT", stores: ["A3"] });
    const managerToken = await registerSession(manager.session.principalId, manager.deviceId, ["A3"]);
    const pulled = await syncPull(syncRequest("/v1/sync/pull", {
      afterCursor: 0, limit: 200
    }, { deviceId: manager.deviceId, token: managerToken }), { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(pulled.status).toBe(200);
    const body = await pulled.json() as { events: Array<{ storeId: string; entityType: string; entityId: string }> };
    expect(body.events.some(event => event.storeId === "A3" && event.entityType === "PRODUCT" && event.entityId === productId)).toBe(true);
    expect(body.events.some(event => event.storeId === "A3" && event.entityType === "CUSTOMER" && event.entityId === customerId)).toBe(true);
    expect(body.events.every(event => event.storeId === "A3")).toBe(true);
  });

  it("allows ADMIN to create, rename and deactivate an account with optimistic version checks", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1"]);
    const accountId = uuid();
    const create = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/accounts/manage", {
        action: "CREATE", accountId, storeId: "A1", accountType: "CASH",
        accountName: "Cash till", expectedVersion: 0
      });
    const created = await worker.fetch(create, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ status: "CREATED", accountId, version: 1 });

    const rename = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/accounts/manage", {
        action: "RENAME", accountId, storeId: "A1", accountName: "Main cash", expectedVersion: 1
      });
    const renamed = await worker.fetch(rename, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ status: "UPDATED", version: 2 });

    const stale = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/accounts/manage", {
        action: "RENAME", accountId, storeId: "A1", accountName: "Stale name", expectedVersion: 1
      });
    const conflict = await worker.fetch(stale, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "VERSION_CONFLICT" });

    const deactivate = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/accounts/manage", {
        action: "DEACTIVATE", accountId, storeId: "A1", expectedVersion: 2
      });
    const deactivated = await worker.fetch(deactivate, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(deactivated.status).toBe(200);
    expect(await deactivated.json()).toMatchObject({ status: "DEACTIVATED", version: 3 });
    const row = await db.prepare("SELECT status,version FROM financial_accounts WHERE account_id=?1")
      .bind(accountId).first<{status:string;version:number}>();
    expect(row).toEqual({ status: "INACTIVE", version: 3 });
  });

  it("denies account management to GERANT and VENDEUR and rejects out-of-scope ADMIN stores", async () => {
    for (const role of ["GERANT", "VENDEUR"] as const) {
      const auth = await signedPrincipal(role, ["A1"]);
      const request = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
        "/v1/finance/accounts/manage", {
          action: "CREATE", accountId: uuid(), storeId: "A1", accountType: "CASH",
          accountName: "Forbidden", expectedVersion: 0
        });
      const response = await worker.fetch(request, { DB: db, FANEVA_ENVIRONMENT: "staging" });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "ADMIN_REQUIRED" });
    }
    const admin = await signedPrincipal("ADMIN", ["A1"]);
    const outside = await signedWorkerRequest(admin.pair, admin.deviceId, admin.token,
      "/v1/finance/accounts/manage", {
        action: "CREATE", accountId: uuid(), storeId: "A2", accountType: "CASH",
        accountName: "Out of scope", expectedVersion: 0
      });
    const denied = await worker.fetch(outside, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "STORE_ACCESS_DENIED" });
  });

  it("creates a shared supplier, receives a store purchase and posts one supplier-payment OUTFLOW", async () => {
    const auth=await signedPrincipal("GERANT",["A1"]);
    const productId=uuid(),accountId=uuid();
    await db.prepare(`INSERT INTO business_products
      (product_id,product_code,name,purchase_price_mga,selling_price_mga,is_active,version,created_at,updated_at)
      VALUES(?1,?2,'Supplier purchase test product',500,900,1,1,?3,?3)`)
      .bind(productId,"SUP-"+uuid().slice(0,8),now).run();
    await db.prepare("INSERT INTO business_stock(store_id,product_id,quantity,version,updated_at) VALUES('A1',?1,3,1,?2)")
      .bind(productId,now).run();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,opening_balance_status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','BANK','Supplier payments','ACTIVE','PENDING_ADMIN',?2,?3,?3,1)`)
      .bind(accountId,auth.principalId,now).run();
    await seedInitialOpening(accountId,"A1","BANK",2000,sharedAdmin.principalId);

    const supplierBody={displayName:"Fournisseur API test",phone:"0340000000",address:"Antananarivo",idempotencyKey:uuid()};
    const supplierRequest=await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/suppliers",supplierBody);
    const supplierResponse=await worker.fetch(supplierRequest,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    const supplierPayload=await supplierResponse.json() as Record<string,unknown>;
    expect(supplierResponse.status,JSON.stringify(supplierPayload)).toBe(201);
    const supplierId=supplierPayload.supplierId as string;

    const supplierReplayRequest=await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/suppliers",supplierBody);
    const supplierReplayResponse=await worker.fetch(supplierReplayRequest,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(supplierReplayResponse.status).toBe(200);
    expect(await supplierReplayResponse.json()).toMatchObject({supplierId,replayed:true});
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_suppliers WHERE idempotency_key=?1")
      .bind(supplierBody.idempotencyKey).first()).toEqual({n:1});

    const supplierKeyReuse=await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/suppliers",
      {...supplierBody,displayName:"Different supplier"});
    const supplierKeyReuseResponse=await worker.fetch(supplierKeyReuse,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(supplierKeyReuseResponse.status).toBe(409);
    expect(await supplierKeyReuseResponse.json()).toMatchObject({error:"IDEMPOTENCY_KEY_REUSED"});

    const purchaseBody={storeId:"A1",supplierId,idempotencyKey:uuid(),
      lines:[{productId,quantity:2,unitCostMga:500}]};
    const purchaseRequest=await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/purchases",purchaseBody);
    const purchaseResponse=await worker.fetch(purchaseRequest,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    const purchasePayload=await purchaseResponse.json() as Record<string,unknown>;
    expect(purchaseResponse.status,JSON.stringify(purchasePayload)).toBe(201);
    const purchaseId=purchasePayload.purchaseId as string;
    expect(purchasePayload).toMatchObject({status:"RECEIVED",totalMga:1000});
    expect(await db.prepare("SELECT quantity FROM business_stock WHERE store_id='A1' AND product_id=?1")
      .bind(productId).first()).toEqual({quantity:5});
    expect(await db.prepare("SELECT COUNT(*) AS n FROM business_stock_movements WHERE reference_id=?1 AND movement_type='RECEIPT'")
      .bind(purchaseId).first()).toEqual({n:1});

    const purchaseReplay=await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/purchases",purchaseBody);
    const purchaseReplayResponse=await worker.fetch(purchaseReplay,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(purchaseReplayResponse.status).toBe(200);
    expect(await purchaseReplayResponse.json()).toMatchObject({purchaseId,replayed:true});

    const paymentBody={storeId:"A1",purchaseId,accountId,idempotencyKey:uuid(),amountMga:400,paymentMethod:"CHEQUE",note:"Acompte fournisseur"};
    const paymentRequest=await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/finance/supplier-payments",paymentBody);
    const paymentResponse=await worker.fetch(paymentRequest,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    const paymentPayload=await paymentResponse.json() as Record<string,unknown>;
    expect(paymentResponse.status,JSON.stringify(paymentPayload)).toBe(201);
    const paymentId=paymentPayload.paymentId as string;
    expect(await db.prepare("SELECT payment_method,payment_category,amount_mga FROM business_supplier_payments WHERE payment_id=?1")
      .bind(paymentId).first()).toEqual({payment_method:"CHEQUE",payment_category:"BANK",amount_mga:400});
    expect(await db.prepare("SELECT transaction_type,direction,amount_mga,payment_method,payment_category FROM financial_transactions WHERE source_type='SUPPLIER_PAYMENT' AND source_id=?1")
      .bind(paymentId).first()).toEqual({transaction_type:"SUPPLIER_PAYMENT",direction:"OUTFLOW",amount_mga:400,payment_method:"CHEQUE",payment_category:"BANK"});
    expect(await db.prepare("SELECT balance_mga FROM financial_account_balances WHERE account_id=?1")
      .bind(accountId).first()).toEqual({balance_mga:1600});

    const paymentReplay=await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/finance/supplier-payments",paymentBody);
    const paymentReplayResponse=await worker.fetch(paymentReplay,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(paymentReplayResponse.status).toBe(200);
    expect(await paymentReplayResponse.json()).toMatchObject({paymentId,replayed:true});
    expect(await db.prepare("SELECT COUNT(*) AS n FROM financial_transactions WHERE source_type='SUPPLIER_PAYMENT' AND source_id=?1")
      .bind(paymentId).first()).toEqual({n:1});

    const overpay=await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/finance/supplier-payments",
      {...paymentBody,idempotencyKey:uuid(),amountMga:601});
    const overpayResponse=await worker.fetch(overpay,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(overpayResponse.status).toBe(409);
    expect(await overpayResponse.json()).toMatchObject({error:"SUPPLIER_PAYMENT_OVERPAYMENT"});

    const supplierRead=await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/suppliers/read",{storeIds:["A1"]});
    const supplierReadResponse=await worker.fetch(supplierRead,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(supplierReadResponse.status).toBe(200);
    const supplierReadPayload=await supplierReadResponse.json() as {suppliers:Array<Record<string,unknown>>;balances:Array<Record<string,unknown>>};
    expect(supplierReadPayload.suppliers.find(s=>s.supplier_id===supplierId)).toMatchObject({
      purchased_mga:1000,paid_mga:400,outstanding_mga:600
    });
    expect(supplierReadPayload.balances).toEqual(expect.arrayContaining([
      expect.objectContaining({supplier_id:supplierId,store_id:"A1",purchased_mga:1000,paid_mga:400,outstanding_mga:600})
    ]));

    const purchaseRead=await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/purchases/read",{storeId:"A1",supplierId});
    const purchaseReadResponse=await worker.fetch(purchaseRead,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(purchaseReadResponse.status).toBe(200);
    const purchaseReadPayload=await purchaseReadResponse.json() as {purchases:Array<Record<string,unknown>>};
    expect(purchaseReadPayload.purchases).toHaveLength(1);
    expect(purchaseReadPayload.purchases[0]).toMatchObject({
      purchase_id:purchaseId,total_mga:1000,paid_mga:400,outstanding_mga:600
    });
    expect(purchaseReadPayload.purchases[0].lines).toHaveLength(1);

    const vendor=await signedPrincipal("VENDEUR",["A1"]);
    const vendorRequest=await signedWorkerRequest(vendor.pair,vendor.deviceId,vendor.token,"/v1/suppliers",
      {displayName:"Forbidden supplier"});
    const vendorResponse=await worker.fetch(vendorRequest,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(vendorResponse.status).toBe(403);
    expect(await vendorResponse.json()).toEqual({error:"PERMISSION_DENIED"});
  });

  it("records one authorized expense OUTFLOW atomically and preserves BANK payment methods", async () => {
    const auth = await signedPrincipal("GERANT", ["A1"]);
    const accountId = uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,opening_balance_status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','BANK','Expense bank','ACTIVE','PENDING_ADMIN',?2,?3,?3,1)`)
      .bind(accountId,auth.principalId,now).run();
    await seedInitialOpening(accountId,"A1","BANK",20000,sharedAdmin.principalId);
    const body = { storeId:"A1", idempotencyKey:uuid(), accountId, category:"ELECTRICITE",
      amountMga:2500, paymentMethod:"VIREMENT", description:"Facture électricité" };
    const request = await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/finance/expenses",body);
    const response = await worker.fetch(request,{ DB:db,FANEVA_ENVIRONMENT:"staging" });
    const payload = await response.json() as Record<string,unknown>;
    expect(response.status,JSON.stringify(payload)).toBe(201);
    expect(payload).toMatchObject({status:"APPLIED"});
    const expenseId = payload.expenseId as string;
    const source = await db.prepare("SELECT category,amount_mga,payment_method,payment_category FROM financial_expenses WHERE expense_id=?1")
      .bind(expenseId).first();
    expect(source).toEqual({category:"ELECTRICITE",amount_mga:2500,payment_method:"VIREMENT",payment_category:"BANK"});
    const ledger = await db.prepare("SELECT transaction_type,direction,amount_mga,payment_method,payment_category FROM financial_transactions WHERE source_type='EXPENSE' AND source_id=?1")
      .bind(expenseId).all();
    expect(ledger.results).toEqual([{transaction_type:"EXPENSE",direction:"OUTFLOW",amount_mga:2500,payment_method:"VIREMENT",payment_category:"BANK"}]);
    expect(await db.prepare("SELECT balance_mga FROM financial_account_balances WHERE account_id=?1")
      .bind(accountId).first()).toEqual({balance_mga:17500});

    const replay = await signedWorkerRequest(auth.pair,auth.deviceId,auth.token,"/v1/finance/expenses",body);
    const replayResponse = await worker.fetch(replay,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(replayResponse.status).toBe(200);
    expect(await replayResponse.json()).toMatchObject({status:"APPLIED",expenseId,replayed:true});
    expect(await db.prepare("SELECT COUNT(*) AS n FROM financial_transactions WHERE source_type='EXPENSE' AND source_id=?1")
      .bind(expenseId).first()).toEqual({n:1});

    const vendor = await signedPrincipal("VENDEUR",["A1"]);
    const deniedRequest = await signedWorkerRequest(vendor.pair,vendor.deviceId,vendor.token,"/v1/finance/expenses",
      {...body,idempotencyKey:uuid()});
    const denied = await worker.fetch(deniedRequest,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({error:"PERMISSION_DENIED"});
  });

  it("atomically transfers between active same-store accounts and replays idempotently", async () => {
    const auth = await signedPrincipal("GERANT", ["A1"]);
    const sourceId = uuid();
    const destinationId = uuid();
    const transferId = uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,opening_balance_status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','BANK','Transfer source','ACTIVE','PENDING_ADMIN',?2,?3,?3,1),
            (?4,'A1','CASH','Transfer destination','ACTIVE','SET',?2,?3,?3,1)`)
      .bind(sourceId, auth.principalId, now, destinationId).run();
    await seedInitialOpening(sourceId,"A1","BANK",10000,sharedAdmin.principalId);

    const body = { storeId:"A1", idempotencyKey:transferId, sourceAccountId:sourceId,
      destinationAccountId:destinationId, amountMga:4000, description:"Test transfer" };
    const request = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token, "/v1/finance/transfers", body);
    const response = await worker.fetch(request, { DB: db, FANEVA_ENVIRONMENT:"staging" });
    const transferPayload = await response.json();
    expect(response.status, JSON.stringify(transferPayload)).toBe(201);
    expect(transferPayload).toMatchObject({ status:"APPLIED", transferId });

    const balances = await db.prepare("SELECT account_id,balance_mga FROM financial_account_balances WHERE account_id IN (?1,?2) ORDER BY account_id")
      .bind(sourceId,destinationId).all<{account_id:string;balance_mga:number}>();
    expect(balances.results).toEqual(expect.arrayContaining([
      { account_id: sourceId, balance_mga: 6000 },
      { account_id: destinationId, balance_mga: 4000 }
    ]));
    const rows = await db.prepare("SELECT transaction_type,account_id,amount_mga FROM financial_transactions WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?1")
      .bind(transferId).all<{transaction_type:string;account_id:string;amount_mga:number}>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results).toEqual(expect.arrayContaining([
      { transaction_type:"TRANSFER_OUT", account_id:sourceId, amount_mga:4000 },
      { transaction_type:"TRANSFER_IN", account_id:destinationId, amount_mga:4000 }
    ]));

    const replay = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token, "/v1/finance/transfers", body);
    const replayResponse = await worker.fetch(replay, { DB: db, FANEVA_ENVIRONMENT:"staging" });
    expect(replayResponse.status).toBe(200);
    expect(await replayResponse.json()).toMatchObject({ status:"APPLIED", transferId, replayed:true });

    const reusedKey = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token, "/v1/finance/transfers", {
      ...body, amountMga:4500
    });
    const reusedKeyResponse = await worker.fetch(reusedKey, { DB: db, FANEVA_ENVIRONMENT:"staging" });
    expect(reusedKeyResponse.status).toBe(409);
    expect(await reusedKeyResponse.json()).toMatchObject({ error:"IDEMPOTENCY_KEY_REUSED" });
  });

  it("logically deletes an eligible transfer pair and preserves opening history", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1"]);
    const sourceId = uuid();
    const destinationId = uuid();
    const transferId = uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,opening_balance_status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','BANK','Delete source','ACTIVE','PENDING_ADMIN',?2,?3,?3,1),
            (?4,'A1','CASH','Delete destination','ACTIVE','SET',?2,?3,?3,1)`)
      .bind(sourceId, auth.principalId, now, destinationId).run();
    await seedInitialOpening(sourceId, "A1", "BANK", 10000, auth.principalId);

    const transferRequest = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/transfers", {
        storeId:"A1", idempotencyKey:transferId, sourceAccountId:sourceId,
        destinationAccountId:destinationId, amountMga:2500, description:"Eligible deletion proof"
      });
    const transferResponse = await worker.fetch(transferRequest, { DB:db, FANEVA_ENVIRONMENT:"staging" });
    expect(transferResponse.status).toBe(201);

    const versions = await db.prepare("SELECT account_id,version FROM financial_accounts WHERE account_id IN (?1,?2)")
      .bind(sourceId,destinationId).all<{account_id:string;version:number}>();
    const sourceVersion = versions.results.find(row => row.account_id === sourceId)?.version;
    const destinationVersion = versions.results.find(row => row.account_id === destinationId)?.version;
    expect(sourceVersion).toBeDefined();
    expect(destinationVersion).toBeDefined();
    const beforeAudit = await db.prepare(`SELECT COUNT(*) AS n FROM security_audit_events
      WHERE event_type='FINANCIAL_ACCOUNT_PAIR_LOGICALLY_DELETED' AND metadata_json LIKE ?1`)
      .bind("%" + transferId + "%").first<{n:number}>();

    const deleteRequest = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/accounts/delete-transfer-pair", {
        storeId:"A1", transferId, sourceAccountId:sourceId, destinationAccountId:destinationId,
        expectedSourceVersion:sourceVersion, expectedDestinationVersion:destinationVersion,
        reason:"Eligible transfer pair cleanup",
        confirmation:"DELETE_TRANSFER_PAIR_AND_ACCOUNTS"
      });
    const deleteResponse = await worker.fetch(deleteRequest, { DB:db, FANEVA_ENVIRONMENT:"staging" });
    const deletePayload = await deleteResponse.json();
    expect(deleteResponse.status, JSON.stringify(deletePayload)).toBe(200);
    expect(deletePayload).toMatchObject({
      status:"LOGICALLY_DELETED", storeId:"A1", transferId,
      inactiveAccountIds:[sourceId,destinationId], transferRowsDeleted:2,
      openingAndAccountingHistoryPreserved:true, auditRecorded:true
    });

    const accountStates = await db.prepare(`SELECT account_id,status,deleted_at,deletion_reason
      FROM financial_accounts WHERE account_id IN (?1,?2)`)
      .bind(sourceId,destinationId).all<{account_id:string;status:string;deleted_at:number|null;deletion_reason:string|null}>();
    expect(accountStates.results).toHaveLength(2);
    expect(accountStates.results.every(row => row.status === "INACTIVE" &&
      row.deleted_at !== null && row.deletion_reason === "Eligible transfer pair cleanup")).toBe(true);

    const transferRows = await db.prepare(`SELECT COUNT(*) AS n FROM financial_transactions
      WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?1`)
      .bind(transferId).first<{n:number}>();
    expect(transferRows?.n).toBe(0);
    const openingRows = await db.prepare(`SELECT COUNT(*) AS n FROM financial_transactions
      WHERE account_id=?1 AND source_type='OPENING_BALANCE'`)
      .bind(sourceId).first<{n:number}>();
    expect(openingRows?.n).toBe(1);

    const audit = await db.prepare(`SELECT COUNT(*) AS n FROM security_audit_events
      WHERE event_type='FINANCIAL_ACCOUNT_PAIR_LOGICALLY_DELETED' AND metadata_json LIKE ?1`)
      .bind("%" + transferId + "%").first<{n:number}>();
    expect(audit?.n).toBe((beforeAudit?.n ?? 0) + 1);
  });

  it("rejects GERANT and VENDEUR from deleting an ADMIN-only transfer pair", async () => {
    const admin = await signedPrincipal("ADMIN", ["A1"]);
    const sourceId = uuid();
    const destinationId = uuid();
    const transferId = uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,opening_balance_status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','BANK','Role guard source','ACTIVE','PENDING_ADMIN',?2,?3,?3,1),
            (?4,'A1','CASH','Role guard destination','ACTIVE','SET',?2,?3,?3,1)`)
      .bind(sourceId, admin.principalId, now, destinationId).run();
    await seedInitialOpening(sourceId, "A1", "BANK", 10000, admin.principalId);
    const transfer = await signedWorkerRequest(admin.pair, admin.deviceId, admin.token,
      "/v1/finance/transfers", {
        storeId:"A1", idempotencyKey:transferId, sourceAccountId:sourceId,
        destinationAccountId:destinationId, amountMga:1000
      });
    const transferResponse = await worker.fetch(transfer, { DB:db, FANEVA_ENVIRONMENT:"staging" });
    expect(transferResponse.status).toBe(201);
    const versions = await db.prepare("SELECT account_id,version FROM financial_accounts WHERE account_id IN (?1,?2)")
      .bind(sourceId,destinationId).all<{account_id:string;version:number}>();
    const sourceVersion = versions.results.find(row => row.account_id === sourceId)!.version;
    const destinationVersion = versions.results.find(row => row.account_id === destinationId)!.version;
    for (const role of ["GERANT", "VENDEUR"] as const) {
      const actor = await signedPrincipal(role, ["A1"]);
      const request = await signedWorkerRequest(actor.pair, actor.deviceId, actor.token,
        "/v1/finance/accounts/delete-transfer-pair", {
          storeId:"A1", transferId, sourceAccountId:sourceId, destinationAccountId:destinationId,
          expectedSourceVersion:sourceVersion, expectedDestinationVersion:destinationVersion,
          reason:"Role authorization test", confirmation:"DELETE_TRANSFER_PAIR_AND_ACCOUNTS"
        });
      const response = await worker.fetch(request, { DB:db, FANEVA_ENVIRONMENT:"staging" });
      expect(response.status, role).toBe(403);
      expect(await response.json()).toMatchObject({ error:"ADMIN_REQUIRED" });
    }
    const remaining = await db.prepare("SELECT COUNT(*) AS n FROM financial_transactions WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?1")
      .bind(transferId).first<{n:number}>();
    expect(remaining?.n).toBe(2);
  });

  it("rejects stale account versions and preserves the transfer pair", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1"]);
    const sourceId = uuid();
    const destinationId = uuid();
    const transferId = uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,opening_balance_status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','BANK','Version source','ACTIVE','PENDING_ADMIN',?2,?3,?3,1),
            (?4,'A1','CASH','Version destination','ACTIVE','SET',?2,?3,?3,1)`)
      .bind(sourceId, auth.principalId, now, destinationId).run();
    await seedInitialOpening(sourceId, "A1", "BANK", 10000, auth.principalId);
    const transfer = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/transfers", {
        storeId:"A1", idempotencyKey:transferId, sourceAccountId:sourceId,
        destinationAccountId:destinationId, amountMga:1000
      });
    expect((await worker.fetch(transfer, { DB:db, FANEVA_ENVIRONMENT:"staging" })).status).toBe(201);
    const versions = await db.prepare("SELECT account_id,version FROM financial_accounts WHERE account_id IN (?1,?2)")
      .bind(sourceId,destinationId).all<{account_id:string;version:number}>();
    const sourceVersion = versions.results.find(row => row.account_id === sourceId)!.version;
    const destinationVersion = versions.results.find(row => row.account_id === destinationId)!.version;
    const request = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/accounts/delete-transfer-pair", {
        storeId:"A1", transferId, sourceAccountId:sourceId, destinationAccountId:destinationId,
        expectedSourceVersion:sourceVersion + 1, expectedDestinationVersion:destinationVersion,
        reason:"Stale version test", confirmation:"DELETE_TRANSFER_PAIR_AND_ACCOUNTS"
      });
    const response = await worker.fetch(request, { DB:db, FANEVA_ENVIRONMENT:"staging" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error:"VERSION_CONFLICT" });
    const accounts = await db.prepare("SELECT status,deleted_at FROM financial_accounts WHERE account_id IN (?1,?2)")
      .bind(sourceId,destinationId).all<{status:string;deleted_at:number|null}>();
    expect(accounts.results.every(row => row.status === "ACTIVE" && row.deleted_at === null)).toBe(true);
  });

  it("blocks logical deletion when either account has any daily-session history", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1"]);
    const sourceId = uuid();
    const destinationId = uuid();
    const transferId = uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,opening_balance_status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','BANK','Daily-session source','ACTIVE','PENDING_ADMIN',?2,?3,?3,1),
            (?4,'A1','CASH','Daily-session destination','ACTIVE','SET',?2,?3,?3,1)`)
      .bind(sourceId, auth.principalId, now, destinationId).run();
    await seedInitialOpening(sourceId, "A1", "BANK", 10000, auth.principalId);
    const transfer = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/transfers", {
        storeId:"A1", idempotencyKey:transferId, sourceAccountId:sourceId,
        destinationAccountId:destinationId, amountMga:1000
      });
    expect((await worker.fetch(transfer, { DB:db, FANEVA_ENVIRONMENT:"staging" })).status).toBe(201);
    await db.prepare(`INSERT INTO financial_daily_sessions
      (session_id,store_id,account_id,business_date,timezone,status,opening_balance_mga,expected_balance_mga,created_at,updated_at)
      VALUES(?1,'A1',?2,date(?3,'unixepoch','+3 hours'),'Africa/Antananarivo','OPEN',10000,10000,?3,?3)`)
      .bind(uuid(), sourceId, now).run();
    const versions = await db.prepare("SELECT account_id,version FROM financial_accounts WHERE account_id IN (?1,?2)")
      .bind(sourceId,destinationId).all<{account_id:string;version:number}>();
    const sourceVersion = versions.results.find(row => row.account_id === sourceId)!.version;
    const destinationVersion = versions.results.find(row => row.account_id === destinationId)!.version;
    const request = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/accounts/delete-transfer-pair", {
        storeId:"A1", transferId, sourceAccountId:sourceId, destinationAccountId:destinationId,
        expectedSourceVersion:sourceVersion, expectedDestinationVersion:destinationVersion,
        reason:"Daily session dependency test", confirmation:"DELETE_TRANSFER_PAIR_AND_ACCOUNTS"
      });
    const response = await worker.fetch(request, { DB:db, FANEVA_ENVIRONMENT:"staging" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error:"FINANCIAL_ACCOUNT_HAS_PROTECTED_HISTORY" });
    const remaining = await db.prepare("SELECT COUNT(*) AS n FROM financial_transactions WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?1")
      .bind(transferId).first<{n:number}>();
    expect(remaining?.n).toBe(2);
  });

  it("rolls back account state and audit when transfer-ledger deletion is silently ignored", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1"]);
    const sourceId = uuid();
    const destinationId = uuid();
    const transferId = uuid();
    const triggerName = "test_block_transfer_delete_" + uuid().replace(/-/g, "");
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,opening_balance_status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','BANK','Rollback source','ACTIVE','PENDING_ADMIN',?2,?3,?3,1),
            (?4,'A1','CASH','Rollback destination','ACTIVE','SET',?2,?3,?3,1)`)
      .bind(sourceId, auth.principalId, now, destinationId).run();
    await seedInitialOpening(sourceId, "A1", "BANK", 10000, auth.principalId);

    const transferRequest = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/transfers", {
        storeId:"A1", idempotencyKey:transferId, sourceAccountId:sourceId,
        destinationAccountId:destinationId, amountMga:2500, description:"Rollback proof transfer"
      });
    const transferResponse = await worker.fetch(transferRequest, { DB:db, FANEVA_ENVIRONMENT:"staging" });
    expect(transferResponse.status).toBe(201);

    const versions = await db.prepare("SELECT account_id,version FROM financial_accounts WHERE account_id IN (?1,?2)")
      .bind(sourceId,destinationId).all<{account_id:string;version:number}>();
    const sourceVersion = versions.results.find(row => row.account_id === sourceId)?.version;
    const destinationVersion = versions.results.find(row => row.account_id === destinationId)?.version;
    expect(sourceVersion).toBeDefined();
    expect(destinationVersion).toBeDefined();
    const beforeAudit = await db.prepare(`SELECT COUNT(*) AS n FROM security_audit_events
      WHERE event_type='FINANCIAL_ACCOUNT_PAIR_LOGICALLY_DELETED' AND metadata_json LIKE ?1`)
      .bind("%" + transferId + "%").first<{n:number}>();

    await db.prepare(`CREATE TRIGGER ${triggerName}
      BEFORE DELETE ON financial_transactions
      WHEN OLD.source_type='ACCOUNT_TRANSFER' AND OLD.source_id='${transferId}'
      BEGIN SELECT RAISE(IGNORE); END`).run();
    try {
      const deleteRequest = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
        "/v1/finance/accounts/delete-transfer-pair", {
          storeId:"A1", transferId, sourceAccountId:sourceId, destinationAccountId:destinationId,
          expectedSourceVersion:sourceVersion, expectedDestinationVersion:destinationVersion,
          reason:"Integration rollback verification",
          confirmation:"DELETE_TRANSFER_PAIR_AND_ACCOUNTS"
        });
      const deleteResponse = await worker.fetch(deleteRequest, { DB:db, FANEVA_ENVIRONMENT:"staging" });
      expect(deleteResponse.status).toBe(409);

      const accountStates = await db.prepare(`SELECT account_id,status,deleted_at FROM financial_accounts
        WHERE account_id IN (?1,?2) ORDER BY account_id`)
        .bind(sourceId,destinationId).all<{account_id:string;status:string;deleted_at:number|null}>();
      expect(accountStates.results).toHaveLength(2);
      expect(accountStates.results.every(row => row.status === "ACTIVE" && row.deleted_at === null)).toBe(true);

      const transferRows = await db.prepare(`SELECT COUNT(*) AS n FROM financial_transactions
        WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?1`)
        .bind(transferId).first<{n:number}>();
      expect(transferRows?.n).toBe(2);

      const afterAudit = await db.prepare(`SELECT COUNT(*) AS n FROM security_audit_events
        WHERE event_type='FINANCIAL_ACCOUNT_PAIR_LOGICALLY_DELETED' AND metadata_json LIKE ?1`)
        .bind("%" + transferId + "%").first<{n:number}>();
      expect(afterAudit?.n).toBe(beforeAudit?.n ?? 0);
    } finally {
      await db.prepare(`DROP TRIGGER IF EXISTS ${triggerName}`).run();
    }
  });

  it("rejects insufficient balance, cross-store accounts, same account and VENDEUR", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1","A2"]);
    const sourceId = uuid();
    const destinationId = uuid();
    const otherStoreId = uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','CASH','Empty source','ACTIVE',?2,?3,?3,1),
            (?4,'A1','BANK','Destination','ACTIVE',?2,?3,?3,1),
            (?5,'A2','CASH','Other store','ACTIVE',?2,?3,?3,1)`)
      .bind(sourceId, auth.principalId, now, destinationId, otherStoreId).run();

    const insufficient = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token, "/v1/finance/transfers", {
      storeId:"A1", idempotencyKey:uuid(), sourceAccountId:sourceId,
      destinationAccountId:destinationId, amountMga:1
    });
    const insufficientResponse = await worker.fetch(insufficient, { DB: db, FANEVA_ENVIRONMENT:"staging" });
    expect(insufficientResponse.status).toBe(409);
    expect(await insufficientResponse.json()).toMatchObject({ error:"INSUFFICIENT_SOURCE_BALANCE" });

    const crossStore = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token, "/v1/finance/transfers", {
      storeId:"A1", idempotencyKey:uuid(), sourceAccountId:sourceId,
      destinationAccountId:otherStoreId, amountMga:1
    });
    const crossStoreResponse = await worker.fetch(crossStore, { DB: db, FANEVA_ENVIRONMENT:"staging" });
    expect(crossStoreResponse.status).toBe(404);

    const sameAccount = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token, "/v1/finance/transfers", {
      storeId:"A1", idempotencyKey:uuid(), sourceAccountId:sourceId,
      destinationAccountId:sourceId, amountMga:1
    });
    const sameAccountResponse = await worker.fetch(sameAccount, { DB: db, FANEVA_ENVIRONMENT:"staging" });
    expect(sameAccountResponse.status).toBe(400);

    const vendor = await signedPrincipal("VENDEUR", ["A1"]);
    const denied = await signedWorkerRequest(vendor.pair, vendor.deviceId, vendor.token, "/v1/finance/transfers", {
      storeId:"A1", idempotencyKey:uuid(), sourceAccountId:sourceId,
      destinationAccountId:destinationId, amountMga:1
    });
    const deniedResponse = await worker.fetch(denied, { DB: db, FANEVA_ENVIRONMENT:"staging" });
    expect(deniedResponse.status).toBe(403);
  });

});

describe("signed mutation readback authorization and disclosure", () => {
  async function signedPrincipal(role: "ADMIN" | "GERANT" | "VENDEUR", stores: string[]) {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    );
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const deviceId = "dev_" + await sha256Hex(spki);
    const existing = await db.prepare("SELECT principal_id FROM auth_principals WHERE role=?1 AND status='ACTIVE' LIMIT 1")
      .bind(role).first<{ principal_id: string }>();
    const principalId = existing?.principal_id ?? ("usr_" + uuid());
    await db.prepare("INSERT INTO device_registry (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at) VALUES(?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3)")
      .bind(deviceId, base64Url(spki), now).run();
    if (!existing) {
      await db.prepare("INSERT INTO auth_principals (principal_id,username_normalized,password_hash,status,created_at,role,display_name) VALUES(?1,?2,'test-hash','ACTIVE',?3,?4,'Readback integration test')")
        .bind(principalId, principalId, now, role).run();
    }
    const storePlaceholders = stores.map((_, index) => "?" + (index + 2)).join(",");
    await db.prepare("DELETE FROM auth_store_grants WHERE principal_id=?1 AND store_id NOT IN (" + storePlaceholders + ")")
      .bind(principalId, ...stores).run();
    for (const store of stores) {
      await db.prepare("INSERT OR IGNORE INTO auth_store_grants (principal_id,store_id,granted_at,granted_by_principal_id) VALUES(?1,?2,?3,?1)")
        .bind(principalId, store, now).run();
    }
    const token = await registerSession(principalId, deviceId, []);
    return { pair, deviceId, token, principalId };
  }

  async function seedMutation(principalId: string, scope: string | null, idempotencyKey = uuid()) {
    const originalDeviceId = "dev_" + "b".repeat(64);
    await db.prepare("INSERT OR IGNORE INTO device_registry (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at) VALUES(?1,'original-device-test-key','ECDSA_P256_SHA256','ACTIVE',1,?2)")
      .bind(originalDeviceId, now).run();
    await db.prepare("INSERT INTO sync_mutations (mutation_id,idempotency_key,principal_id,device_id,request_sha256_hex,entity_type,action,status,response_json,store_scope_json,created_at) VALUES(?1,?2,?3,?4,?5,'TRANSFER','CREATE','APPLIED',?6,?7,?8)")
      .bind("mut_" + uuid().replace(/-/g, ""), idempotencyKey, principalId, originalDeviceId,
        "a".repeat(64),
        JSON.stringify({ idempotencyKey, status: "APPLIED", entityId: uuid(), version: 1,
          payload: { privateOriginalMutation: "must-not-be-returned" } }),
        scope, now).run();
    return { originalDeviceId, idempotencyKey };
  }

  it("persists a signed generic Push scope and reads it back from a second device", async () => {
    const originalAuth = await signedPrincipal("ADMIN", ["A1", "A2"]);
    const productId = uuid();
    const mutation = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "PRODUCT", action: "UPSERT",
      entityId: productId, expectedVersion: 0,
      payload: { productCode: "READBACK-" + uuid().slice(0, 8), name: "Readback Product",
        category: "Readback", purchasePriceMga: 100, sellingPriceMga: 150, isActive: true }
    };
    const push = await signedWorkerRequest(originalAuth.pair, originalAuth.deviceId, originalAuth.token,
      "/v1/sync/push", { protocolVersion: 1, mutations: [mutation] });
    const pushed = await worker.fetch(push, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(pushed.status).toBe(200);
    expect(await pushed.json()).toMatchObject({ results: [{ status: "APPLIED", entityId: productId }] });

    const stored = await db.prepare("SELECT store_scope_json FROM sync_mutations WHERE principal_id=?1 AND device_id=?2 AND idempotency_key=?3")
      .bind(originalAuth.principalId, originalAuth.deviceId, mutation.idempotencyKey)
      .first<{ store_scope_json: string }>();
    expect(stored?.store_scope_json).toBe('["A1","A2"]');

    const nextPair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    );
    const nextSpki = new Uint8Array(await crypto.subtle.exportKey("spki", nextPair.publicKey));
    const nextDeviceId = "dev_" + await sha256Hex(nextSpki);
    await db.prepare("INSERT INTO device_registry (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at) VALUES(?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3)")
      .bind(nextDeviceId, base64Url(nextSpki), now).run();
    const nextToken = await registerSession(originalAuth.principalId, nextDeviceId, []);
    const readback = await signedWorkerRequest(nextPair, nextDeviceId, nextToken,
      "/v1/sync/mutations/readback", {
        originalDeviceId: originalAuth.deviceId, idempotencyKey: mutation.idempotencyKey
      });
    const response = await worker.fetch(readback, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      idempotencyKey: mutation.idempotencyKey, entityType: "PRODUCT", action: "UPSERT",
      status: "APPLIED", result: { idempotencyKey: mutation.idempotencyKey, status: "APPLIED", entityId: productId, version: 1 }
    });
  });

  it("persists the granted-store readback scope for a global CUSTOMER Push", async () => {
    const originalAuth = await signedPrincipal("ADMIN", ["A2"]);
    const customerId = uuid();
    const mutation = {
      mutationId: uuid(), idempotencyKey: uuid(), entityType: "CUSTOMER", action: "UPSERT",
      entityId: customerId, expectedVersion: 0,
      payload: { displayName: "Readback Global Customer", phone: "0340000098", address: "A2" }
    };
    const push = await signedWorkerRequest(originalAuth.pair, originalAuth.deviceId, originalAuth.token,
      "/v1/sync/push", { protocolVersion: 1, mutations: [mutation] });
    const pushed = await worker.fetch(push, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(pushed.status).toBe(200);
    expect(await pushed.json()).toMatchObject({ results: [{ status: "APPLIED", entityId: customerId }] });

    const stored = await db.prepare("SELECT store_scope_json FROM sync_mutations WHERE principal_id=?1 AND device_id=?2 AND idempotency_key=?3")
      .bind(originalAuth.principalId, originalAuth.deviceId, mutation.idempotencyKey)
      .first<{ store_scope_json: string }>();
    expect(stored?.store_scope_json).toBe('["A2"]');

    const nextPair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    );
    const nextSpki = new Uint8Array(await crypto.subtle.exportKey("spki", nextPair.publicKey));
    const nextDeviceId = "dev_" + await sha256Hex(nextSpki);
    await db.prepare("INSERT INTO device_registry (device_id,public_key_spki_b64url,key_algorithm,status,key_version,created_at) VALUES(?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3)")
      .bind(nextDeviceId, base64Url(nextSpki), now).run();
    const nextToken = await registerSession(originalAuth.principalId, nextDeviceId, []);
    const readback = await signedWorkerRequest(nextPair, nextDeviceId, nextToken,
      "/v1/sync/mutations/readback", {
        originalDeviceId: originalAuth.deviceId, idempotencyKey: mutation.idempotencyKey
      });
    const response = await worker.fetch(readback, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      idempotencyKey: mutation.idempotencyKey, entityType: "CUSTOMER", action: "UPSERT",
      status: "APPLIED", result: { idempotencyKey: mutation.idempotencyKey, status: "APPLIED", entityId: customerId, version: 1 }
    });
  });

  it("rejects attempts to change a persisted mutation store scope", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1", "A2"]);
    const original = await seedMutation(auth.principalId, '["A1","A2"]');
    await expect(db.prepare(`UPDATE sync_mutations SET store_scope_json='["A1"]' WHERE principal_id=?1 AND device_id=?2 AND idempotency_key=?3`)
      .bind(auth.principalId, original.originalDeviceId, original.idempotencyKey).run())
      .rejects.toThrow(/SYNC_MUTATION_SCOPE_IMMUTABLE/);
    const unchanged = await db.prepare("SELECT store_scope_json FROM sync_mutations WHERE principal_id=?1 AND device_id=?2 AND idempotency_key=?3")
      .bind(auth.principalId, original.originalDeviceId, original.idempotencyKey)
      .first<{ store_scope_json: string }>();
    expect(unchanged?.store_scope_json).toBe('["A1","A2"]');
  });

  it("fails closed for malformed or non-canonical stored scopes", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1", "A2", "A3", "A4", "A5"]);
    for (const scope of ['["A6"]', '["A1","A1"]', '["A2","A1"]']) {
      const original = await seedMutation(auth.principalId, scope);
      const request = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
        "/v1/sync/mutations/readback", original);
      const response = await worker.fetch(request, { DB: db, FANEVA_ENVIRONMENT: "staging" });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "MUTATION_READBACK_UNAVAILABLE" });
    }
  });

  it("allows an ADMIN on both stores to read a prior-device outcome without disclosing stored payload", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1", "A2"]);
    const original = await seedMutation(auth.principalId, '["A1","A2"]');
    const request = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/sync/mutations/readback", original);
    const response = await worker.fetch(request, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, any>;
    expect(body).toMatchObject({
      idempotencyKey: original.idempotencyKey, entityType: "TRANSFER", action: "CREATE",
      status: "APPLIED", result: { idempotencyKey: original.idempotencyKey, status: "APPLIED", version: 1 }
    });
    expect(body.result).not.toHaveProperty("payload");
    expect(JSON.stringify(body)).not.toContain("privateOriginalMutation");
  });

  it("denies transfer readback when the ADMIN lacks either endpoint store grant", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1"]);
    const original = await seedMutation(auth.principalId, '["A1","A2"]');
    const request = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/sync/mutations/readback", original);
    const response = await worker.fetch(request, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "MUTATION_READBACK_UNAVAILABLE" });
  });

  it("denies GERANT and VENDEUR readback even when all scoped grants are present", async () => {
    for (const role of ["GERANT", "VENDEUR"] as const) {
      const auth = await signedPrincipal(role, ["A1", "A2"]);
      const original = await seedMutation(auth.principalId, '["A1","A2"]');
      const request = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
        "/v1/sync/mutations/readback", original);
      const response = await worker.fetch(request, { DB: db, FANEVA_ENVIRONMENT: "staging" });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "ADMIN_REQUIRED" });
    }
  });

  it("fails closed for historical mutation rows without a trusted store scope", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1", "A2"]);
    const original = await seedMutation(auth.principalId, null);
    const request = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/sync/mutations/readback", original);
    const response = await worker.fetch(request, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "MUTATION_READBACK_UNAVAILABLE" });
  });

  it("returns financial accounts and derived balances only within authenticated store grants", async () => {
    const auth = await signedPrincipal("ADMIN", ["A1", "A2"]);
    const accountId = uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,opening_balance_status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','BANK','Bank A1','ACTIVE','PENDING_ADMIN',?2,?3,?3,1)`)
      .bind(accountId, auth.principalId, now).run();
    await seedInitialOpening(accountId,"A1","BANK",25000,auth.principalId);
    const request = await signedWorkerRequest(auth.pair, auth.deviceId, auth.token,
      "/v1/finance/accounts", {});
    const response = await worker.fetch(request, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(response.status).toBe(200);
    const body = await response.json() as { accounts: Array<Record<string, unknown>>; storeIds: string[] };
    expect(body.storeIds).toEqual(["A1", "A2"]);
    expect(body.accounts).toContainEqual(expect.objectContaining({
      account_id: accountId, store_id: "A1", account_type: "BANK", balance_mga: 25000
    }));
    expect(body.accounts.every(row => row.store_id === "A1" || row.store_id === "A2")).toBe(true);
  });

  it("denies VENDEUR and rejects a GERANT request outside granted stores", async () => {
    const vendor = await signedPrincipal("VENDEUR", ["A1"]);
    const vendorRequest = await signedWorkerRequest(vendor.pair, vendor.deviceId, vendor.token,
      "/v1/finance/accounts", {});
    const vendorResponse = await worker.fetch(vendorRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(vendorResponse.status).toBe(403);
    expect(await vendorResponse.json()).toEqual({ error: "PERMISSION_DENIED" });

    const manager = await signedPrincipal("GERANT", ["A1"]);
    const managerRequest = await signedWorkerRequest(manager.pair, manager.deviceId, manager.token,
      "/v1/finance/accounts", { storeId: "A2" });
    const managerResponse = await worker.fetch(managerRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(managerResponse.status).toBe(403);
    expect(await managerResponse.json()).toEqual({ error: "STORE_ACCESS_DENIED" });
  });

  it("opens a daily account session, accepts a GERANT no-movement close and requires ADMIN approval", async () => {
    const manager = await signedPrincipal("GERANT", ["A1"]);
    const admin = await signedPrincipal("ADMIN", ["A1"]);
    const accountId = uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','CASH','Daily closing cash','ACTIVE',?2,?3,?3,1)`)
      .bind(accountId, manager.principalId, now).run();
    const openRequest = await signedWorkerRequest(manager.pair, manager.deviceId, manager.token,
      "/v1/finance/daily-closings/open", { storeId: "A1" });
    const opened = await worker.fetch(openRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(opened.status).toBe(200);
    const openedBody = await opened.json() as { sessions: Array<Record<string, unknown>>; blockedAccounts: Array<{accountId:string}> };
    expect(openedBody.blockedAccounts.some(row => row.accountId === accountId)).toBe(false);
    const daily = openedBody.sessions.find(row => row.account_id === accountId);
    expect(daily).toMatchObject({ status: "OPEN", opening_balance_mga: 0, expected_balance_mga: 0 });
    const sessionId = String(daily?.session_id);
    const version = Number(daily?.version);
    const openingRequest = await signedWorkerRequest(manager.pair, manager.deviceId, manager.token,
      "/v1/finance/daily-closings/opening-confirm", { sessionId, countedOpeningBalanceMga: 0, expectedVersion: version });
    const openingResponse = await worker.fetch(openingRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(openingResponse.status).toBe(200);
    expect(await openingResponse.json()).toMatchObject({ status: "CONFIRMED", differenceMga: 0, version: version + 1 });
    const submitRequest = await signedWorkerRequest(manager.pair, manager.deviceId, manager.token,
      "/v1/finance/daily-closings/submit", {
        sessionId, countedBalanceMga: 0, noMovementConfirmed: true,
        closingReason: "AUCUN_MOUVEMENT", expectedVersion: version + 1
      });
    const submitted = await worker.fetch(submitRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(submitted.status).toBe(200);
    expect(await submitted.json()).toMatchObject({
      status: "CLOSING_SUBMITTED", expectedBalanceMga: 0, countedBalanceMga: 0, differenceMga: 0
    });
    const decisionRequest = await signedWorkerRequest(admin.pair, admin.deviceId, admin.token,
      "/v1/finance/daily-closings/decision", {
        sessionId, decision: "APPROVE", expectedVersion: version + 2
      });
    const decision = await worker.fetch(decisionRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(decision.status).toBe(200);
    expect(await decision.json()).toMatchObject({ status: "APPROVED", sessionId, version: version + 4 });
    const saved = await db.prepare("SELECT status,validated_by FROM financial_daily_sessions WHERE session_id=?1")
      .bind(sessionId).first<{status:string;validated_by:string}>();
    expect(saved).toEqual({ status: "APPROVED", validated_by: admin.principalId });
    await expect(db.prepare("UPDATE financial_daily_sessions SET correction_reason='mutate' WHERE session_id=?1")
      .bind(sessionId).run()).rejects.toThrow(/FINANCIAL_DAILY_SESSION_FINAL_IMMUTABLE/);
  });

  it("denies VENDEUR daily closing access", async () => {
    const vendor = await signedPrincipal("VENDEUR", ["A1"]);
    const deniedRequest = await signedWorkerRequest(vendor.pair, vendor.deviceId, vendor.token,
      "/v1/finance/daily-closings/open", { storeId: "A1" });
    const denied = await worker.fetch(deniedRequest, { DB: db, FANEVA_ENVIRONMENT: "staging" });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "PERMISSION_DENIED" });
  });

  it("reopens a rejected daily close only as a new ADMIN-approved linked session", async () => {
    const manager=await signedPrincipal("GERANT",["A1"]);
    const admin=await signedPrincipal("ADMIN",["A1"]);
    const accountId=uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','CASH','Reopen daily cash','ACTIVE',?2,?3,?3,1)`)
      .bind(accountId,manager.principalId,now).run();
    const openReq=await signedWorkerRequest(manager.pair,manager.deviceId,manager.token,
      "/v1/finance/daily-closings/open",{storeId:"A1"});
    const openRes=await worker.fetch(openReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(openRes.status).toBe(200);
    const openBody=await openRes.json() as {sessions:Array<Record<string,unknown>>};
    const original=openBody.sessions.find(x=>x.account_id===accountId)!;
    const originalId=String(original.session_id), version=Number(original.version);
    const openingReq=await signedWorkerRequest(manager.pair,manager.deviceId,manager.token,
      "/v1/finance/daily-closings/opening-confirm",{sessionId:originalId,countedOpeningBalanceMga:0,expectedVersion:version});
    const openingRes=await worker.fetch(openingReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(openingRes.status).toBe(200);
    const submitReq=await signedWorkerRequest(manager.pair,manager.deviceId,manager.token,
      "/v1/finance/daily-closings/submit",{sessionId:originalId,countedBalanceMga:0,
        noMovementConfirmed:true,closingReason:"AUCUN_MOUVEMENT",expectedVersion:version+1});
    const submitRes=await worker.fetch(submitReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(submitRes.status).toBe(200);
    const rejectReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/decision",{sessionId:originalId,decision:"REJECT",
        reason:"Manque de justificatif",expectedVersion:version+2});
    const rejectRes=await worker.fetch(rejectReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(rejectRes.status).toBe(200);
    const requestId=uuid();
    const reopenReq=await signedWorkerRequest(manager.pair,manager.deviceId,manager.token,
      "/v1/finance/daily-closings/reopen-request",{requestId,sessionId:originalId,
        reason:"Pièce justificative ajoutée"});
    const reopenRes=await worker.fetch(reopenReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(reopenRes.status).toBe(201);
    const approveReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/reopen-decision",{requestId,decision:"APPROVE"});
    const approveRes=await worker.fetch(approveReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(approveRes.status).toBe(200);
    const approved=await approveRes.json() as {newSessionId:string;status:string};
    expect(approved.status).toBe("APPROVED");
    const old=await db.prepare("SELECT status,version FROM financial_daily_sessions WHERE session_id=?1")
      .bind(originalId).first<{status:string;version:number}>();
    expect(old).toEqual({status:"REJECTED",version:version+4});
    const child=await db.prepare("SELECT status,reopened_from_session_id,correction_reason FROM financial_daily_sessions WHERE session_id=?1")
      .bind(approved.newSessionId).first<{status:string;reopened_from_session_id:string;correction_reason:string}>();
    expect(child).toEqual({status:"OPEN",reopened_from_session_id:originalId,correction_reason:"Pièce justificative ajoutée"});
    await expect(db.prepare("UPDATE financial_daily_sessions SET correction_reason='rewrite' WHERE session_id=?1")
      .bind(originalId).run()).rejects.toThrow(/FINANCIAL_DAILY_SESSION_FINAL_IMMUTABLE/);
  });

  it("requires an ADMIN cash adjustment for a non-zero closing difference and applies one signed ledger entry", async () => {
    const manager=await signedPrincipal("GERANT",["A1"]);
    const admin=await signedPrincipal("ADMIN",["A1"]);
    const accountId=uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','CASH','Cash adjustment test','ACTIVE',?2,?3,?3,1)`)
      .bind(accountId,manager.principalId,now).run();
    await db.prepare(`INSERT INTO financial_transactions
      (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
       payment_method,payment_category,source_type,source_id,idempotency_key,description,
       status,occurred_at,created_by,created_at)
      VALUES(?1,'A1',?2,'SALE_RECEIPT','INFLOW',100,'CASH','CASH','SALE',?3,?4,
       'Movement du jour','CONFIRMED',?5,?6,?5)`)
      .bind(uuid(),accountId,uuid(),uuid(),now,manager.principalId).run();
    const openReq=await signedWorkerRequest(manager.pair,manager.deviceId,manager.token,
      "/v1/finance/daily-closings/open",{storeId:"A1"});
    const openRes=await worker.fetch(openReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    const openBody=await openRes.json() as {sessions:Array<Record<string,unknown>>};
    const closing=openBody.sessions.find(x=>x.account_id===accountId)!;
    const sessionId=String(closing.session_id),version=Number(closing.version);
    const openingReq=await signedWorkerRequest(manager.pair,manager.deviceId,manager.token,
      "/v1/finance/daily-closings/opening-confirm",{sessionId,countedOpeningBalanceMga:0,expectedVersion:version});
    const openingRes=await worker.fetch(openingReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(openingRes.status).toBe(200);
    const submitReq=await signedWorkerRequest(manager.pair,manager.deviceId,manager.token,
      "/v1/finance/daily-closings/submit",{sessionId,countedBalanceMga:90,
        noMovementConfirmed:false,expectedVersion:version+1});
    const submitRes=await worker.fetch(submitReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(submitRes.status).toBe(200);
    const preAdjustApprove=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/decision",{sessionId,decision:"APPROVE",expectedVersion:version+2});
    const preAdjustResponse=await worker.fetch(preAdjustApprove,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(preAdjustResponse.status).toBe(409);
    expect(await preAdjustResponse.json()).toMatchObject({error:"CASH_ADJUSTMENT_REQUIRED",differenceMga:-10});
    const idempotencyKey=uuid();
    const adjustReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/adjustment",{sessionId,idempotencyKey,reason:"Ecart caisse vérifié",
        expectedVersion:version+2});
    const adjustRes=await worker.fetch(adjustReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(adjustRes.status).toBe(200);
    const adjusted=await adjustRes.json();
    expect(adjusted).toMatchObject({status:"APPLIED",amountMga:10,direction:"OUTFLOW",version:version+3});
    const ledger=await db.prepare(`SELECT transaction_type,direction,amount_mga FROM financial_transactions
      WHERE source_type='CASH_ADJUSTMENT' AND source_id=?1`).bind((adjusted as any).adjustmentId)
      .first<{transaction_type:string;direction:string;amount_mga:number}>();
    expect(ledger).toEqual({transaction_type:"CASH_ADJUSTMENT",direction:"OUTFLOW",amount_mga:10});
    const replayReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/adjustment",{sessionId,idempotencyKey,reason:"Ecart caisse vérifié",
        expectedVersion:version+2});
    const replayRes=await worker.fetch(replayReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toMatchObject({status:"APPLIED",replayed:true});
    const approveReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/decision",{sessionId,decision:"APPROVE",expectedVersion:version+3});
    const approveRes=await worker.fetch(approveReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(approveRes.status).toBe(200);
    expect(await approveRes.json()).toMatchObject({status:"APPROVED"});
  });

  it("blocks ledger writes until opening confirmation and applies ADMIN opening adjustment", async () => {
    const manager=await signedPrincipal("GERANT",["A1"]);
    const admin=await signedPrincipal("ADMIN",["A1"]);
    const accountId=uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','CASH','Opening confirmation test','ACTIVE',?2,?3,?3,1)`)
      .bind(accountId,manager.principalId,now).run();
    const openReq=await signedWorkerRequest(manager.pair,manager.deviceId,manager.token,
      "/v1/finance/daily-closings/open",{storeId:"A1"});
    const openRes=await worker.fetch(openReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(openRes.status).toBe(200);
    const opened=await openRes.json() as {sessions:Array<Record<string,unknown>>};
    const daily=opened.sessions.find(x=>x.account_id===accountId)!;
    const sessionId=String(daily.session_id),version=Number(daily.version);
    await expect(db.prepare(`INSERT INTO financial_transactions
      (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
       payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
      VALUES(?1,'A1',?2,'SALE_RECEIPT','INFLOW',1,'CASH','CASH','SALE',?3,?4,
       'Blocked before opening confirmation','CONFIRMED',?5,?6,?5)`)
      .bind(uuid(),accountId,uuid(),uuid(),now,manager.principalId).run())
      .rejects.toThrow(/FINANCIAL_DAILY_SESSION_CLOSED_OR_OPENING_UNCONFIRMED/);
    const adminCannotConfirm=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/opening-confirm",{sessionId,countedOpeningBalanceMga:50,expectedVersion:version});
    const adminCannotConfirmRes=await worker.fetch(adminCannotConfirm,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(adminCannotConfirmRes.status).toBe(403);
    const confirmReq=await signedWorkerRequest(manager.pair,manager.deviceId,manager.token,
      "/v1/finance/daily-closings/opening-confirm",{sessionId,countedOpeningBalanceMga:50,expectedVersion:version});
    const confirmRes=await worker.fetch(confirmReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(confirmRes.status).toBe(200);
    expect(await confirmRes.json()).toMatchObject({status:"PENDING_ADMIN_VALIDATION",differenceMga:50,version:version+1});
    const decisionReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/opening-decision",{sessionId,decision:"APPROVE",expectedVersion:version+1});
    const decisionRes=await worker.fetch(decisionReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(decisionRes.status).toBe(200);
    expect(await decisionRes.json()).toMatchObject({status:"PENDING_CASH_ADJUSTMENT",version:version+2});
    const idempotencyKey=uuid();
    const adjustReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/opening-adjustment",{sessionId,idempotencyKey,
        reason:"Ecart à l'ouverture vérifié",expectedVersion:version+2});
    const adjustRes=await worker.fetch(adjustReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(adjustRes.status).toBe(200);
    expect(await adjustRes.json()).toMatchObject({status:"APPLIED",amountMga:50,direction:"INFLOW",version:version+3});
    const saved=await db.prepare(`SELECT opening_status,opening_balance_mga,expected_balance_mga,
      opening_difference_mga FROM financial_daily_sessions WHERE session_id=?1`)
      .bind(sessionId).first<Record<string,unknown>>();
    expect(saved).toEqual({opening_status:"CONFIRMED",opening_balance_mga:50,expected_balance_mga:50,opening_difference_mga:0});
    const balance=await db.prepare("SELECT balance_mga FROM financial_account_balances WHERE account_id=?1")
      .bind(accountId).first<{balance_mga:number}>();
    expect(balance?.balance_mga).toBe(50);
  });

  it("scheduled midnight opening is idempotent and records SYSTEM_CRON provenance", async () => {
    const admin=await signedPrincipal("ADMIN",["A1"]);
    const accountId=uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','CASH','Scheduled opening test','ACTIVE',?2,?3,?3,1)`)
      .bind(accountId,admin.principalId,now).run();
    const first=await openScheduledDailyFinancialSessions({DB:db} as never);
    expect(first.timezone).toBe("Africa/Antananarivo");
    const daily=first.sessions.find(x=>x.account_id===accountId);
    expect(daily).toBeDefined();
    expect(daily?.opening_status).toBe("PENDING_GERANT_CONFIRMATION");
    const second=await openScheduledDailyFinancialSessions({DB:db} as never);
    expect(second.sessions.filter(x=>x.account_id===accountId)).toHaveLength(1);
    const events=await db.prepare(`SELECT metadata_json FROM financial_daily_session_events
      WHERE session_id=?1 AND event_type='OPENED'`).bind(daily?.session_id).all<{metadata_json:string}>();
    expect(events.results).toHaveLength(1);
    expect(JSON.parse(events.results?.[0].metadata_json ?? "{}")).toMatchObject({actorType:"SCHEDULED_CRON"});
  });

  it("requires ADMIN to set immutable account opening and correct it with a separate signed ledger entry", async () => {
    const admin=await signedPrincipal("ADMIN",["A1"]);
    const gerant=await signedPrincipal("GERANT",["A1"]);
    const accountId=uuid();
    const createReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/manage",{action:"CREATE",accountId,storeId:"A1",accountType:"CASH",
        accountName:"Opening balance API test",expectedVersion:0});
    const createRes=await worker.fetch(createReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(createRes.status).toBe(201);
    expect(await createRes.json()).toMatchObject({status:"CREATED",openingBalanceStatus:"PENDING_ADMIN",version:1});
    const createReplay=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/manage",{action:"CREATE",accountId,storeId:"A1",accountType:"CASH",
        accountName:"Opening balance API test",expectedVersion:0});
    expect(await (await worker.fetch(createReplay,{DB:db,FANEVA_ENVIRONMENT:"staging"})).json())
      .toMatchObject({status:"CREATED",openingBalanceStatus:"PENDING_ADMIN",replayed:true});
    const idempotencyKey=uuid();
    const payload={accountId,storeId:"A1",amountMga:500,reason:"Solde initial vérifié",
      idempotencyKey,expectedVersion:1};
    const deniedReq=await signedWorkerRequest(gerant.pair,gerant.deviceId,gerant.token,
      "/v1/finance/accounts/opening-balance",payload);
    expect((await worker.fetch(deniedReq,{DB:db,FANEVA_ENVIRONMENT:"staging"})).status).toBe(403);
    const setReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/opening-balance",payload);
    const setRes=await worker.fetch(setReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(setRes.status).toBe(200);
    expect(await setRes.json()).toMatchObject({status:"SET",amountMga:500,version:2});
    const replayReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/opening-balance",payload);
    expect(await (await worker.fetch(replayReq,{DB:db,FANEVA_ENVIRONMENT:"staging"})).json())
      .toMatchObject({status:"SET",amountMga:500,replayed:true});
    const correctionKey=uuid();
    const correctionPayload={accountId,storeId:"A1",deltaMga:-75,reason:"Rectification du solde initial",
      idempotencyKey:correctionKey,expectedVersion:2};
    const correctionReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/opening-correction",correctionPayload);
    const correctionRes=await worker.fetch(correctionReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(correctionRes.status).toBe(200);
    expect(await correctionRes.json()).toMatchObject({status:"APPLIED",deltaMga:-75,direction:"OUTFLOW",amountMga:75,version:3});
    const correctionReplay=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/opening-correction",correctionPayload);
    expect(await (await worker.fetch(correctionReplay,{DB:db,FANEVA_ENVIRONMENT:"staging"})).json())
      .toMatchObject({status:"APPLIED",deltaMga:-75,replayed:true});
    const balance=await db.prepare("SELECT balance_mga FROM financial_account_balances WHERE account_id=?1")
      .bind(accountId).first<{balance_mga:number}>();
    expect(balance?.balance_mga).toBe(425);
    const openReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/open",{storeId:"A1"});
    const openRes=await worker.fetch(openReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(openRes.status).toBe(200);
    const opened=await openRes.json() as {sessions:Array<Record<string,unknown>>};
    const daily=opened.sessions.find(x=>x.account_id===accountId);
    expect(daily).toMatchObject({opening_balance_mga:425,expected_balance_mga:425,opening_status:"PENDING_GERANT_CONFIRMATION"});
  });

  it("allows ADMIN-only initial account opening and explicit signed correction", async () => {
    const admin=await signedPrincipal("ADMIN",["A1"]);
    const gerant=await signedPrincipal("GERANT",["A1"]);
    const accountId=uuid();
    const createReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/manage",{action:"CREATE",accountId,storeId:"A1",accountType:"CASH",
        accountName:"Opening balance API test",expectedVersion:0});
    const createRes=await worker.fetch(createReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(createRes.status).toBe(201);
    expect(await createRes.json()).toMatchObject({status:"CREATED",openingBalanceStatus:"PENDING_ADMIN",version:1});
    await expect(db.prepare(`INSERT INTO financial_transactions
      (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
       payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
      VALUES(?1,'A1',?2,'SALE_RECEIPT','INFLOW',1,'CASH','CASH','SALE',?3,?4,
       'Blocked before ADMIN opening','CONFIRMED',?5,?6,?5)`)
      .bind(uuid(),accountId,uuid(),uuid(),now,admin.principalId).run())
      .rejects.toThrow(/FINANCIAL_ACCOUNT_OPENING_NOT_SET/);
    const openingKey=uuid();
    const openingPayload={accountId,storeId:"A1",amountMga:500,reason:"Solde initial vérifié",
      idempotencyKey:openingKey,expectedVersion:1};
    const denied=await signedWorkerRequest(gerant.pair,gerant.deviceId,gerant.token,
      "/v1/finance/accounts/opening-balance",openingPayload);
    expect((await worker.fetch(denied,{DB:db,FANEVA_ENVIRONMENT:"staging"})).status).toBe(403);
    const openingReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/opening-balance",openingPayload);
    const openingRes=await worker.fetch(openingReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(openingRes.status).toBe(200);
    expect(await openingRes.json()).toMatchObject({status:"SET",amountMga:500,version:2});
    const openingReplay=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/opening-balance",openingPayload);
    expect(await (await worker.fetch(openingReplay,{DB:db,FANEVA_ENVIRONMENT:"staging"})).json())
      .toMatchObject({status:"SET",amountMga:500,replayed:true});
    const correctionKey=uuid();
    const correctionPayload={accountId,storeId:"A1",deltaMga:-75,reason:"Rectification du solde initial",
      idempotencyKey:correctionKey,expectedVersion:2};
    const correctionReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/opening-correction",correctionPayload);
    const correctionRes=await worker.fetch(correctionReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(correctionRes.status).toBe(200);
    expect(await correctionRes.json()).toMatchObject({status:"APPLIED",deltaMga:-75,direction:"OUTFLOW",amountMga:75,version:3});
    const correctionReplay=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts/opening-correction",correctionPayload);
    expect(await (await worker.fetch(correctionReplay,{DB:db,FANEVA_ENVIRONMENT:"staging"})).json())
      .toMatchObject({status:"APPLIED",deltaMga:-75,replayed:true});
    const balance=await db.prepare("SELECT balance_mga FROM financial_account_balances WHERE account_id=?1")
      .bind(accountId).first<{balance_mga:number}>();
    expect(balance?.balance_mga).toBe(425);
    const accountsReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/accounts",{storeId:"A1"});
    const accountsRes=await worker.fetch(accountsReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    const accounts=await accountsRes.json() as {accounts:Array<Record<string,unknown>>};
    expect(accounts.accounts.find(x=>x.account_id===accountId))
      .toMatchObject({opening_balance_status:"SET",opening_balance_mga:500,version:3,balance_mga:425});
    const openReq=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/daily-closings/open",{storeId:"A1"});
    const openRes=await worker.fetch(openReq,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(openRes.status).toBe(200);
    const opened=await openRes.json() as {sessions:Array<Record<string,unknown>>};
    const daily=opened.sessions.find(x=>x.account_id===accountId);
    expect(daily).toMatchObject({opening_balance_mga:425,expected_balance_mga:425,opening_status:"PENDING_GERANT_CONFIRMATION"});
  });

  it("returns store-scoped Cash Flow dashboard totals without treating opening balances as receipts", async () => {
    const admin=await signedPrincipal("ADMIN",["A1"]);
    const accountId=uuid();
    await db.prepare(`INSERT INTO financial_accounts
      (account_id,store_id,account_type,account_name,status,opening_balance_status,created_by,created_at,updated_at,version)
      VALUES(?1,'A1','CASH','Dashboard account','ACTIVE','PENDING_ADMIN',?2,?3,?3,1)`)
      .bind(accountId,admin.principalId,now).run();
    await seedInitialOpening(accountId,"A1","CASH",12500,admin.principalId);
    // Use an isolated future business date so shared D1 fixtures from other tests cannot affect period totals.
    const date="2099-01-01";
    const request=await signedWorkerRequest(admin.pair,admin.deviceId,admin.token,
      "/v1/finance/dashboard-report",{storeIds:["A1"],fromDate:date,toDate:date});
    const response=await worker.fetch(request,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(response.status).toBe(200);
    const body=await response.json() as {accounts:Array<Record<string,unknown>>;
      cashFlow:Array<Record<string,unknown>>;storeIds:string[];definitions:Record<string,string>};
    expect(body.storeIds).toEqual(["A1"]);
    expect(body.accounts.find(x=>x.account_id===accountId)).toMatchObject({balance_mga:12500});
    expect(body.cashFlow.find(x=>x.store_id==="A1")??{
      receipts_mga:0,operating_outflows_mga:0,adjustments_in_mga:0,adjustments_out_mga:0
    }).toMatchObject({receipts_mga:0,operating_outflows_mga:0,adjustments_in_mga:0,adjustments_out_mga:0});
    expect(body.definitions.cashReceipts).toContain("unpaid credit sales excluded");
  });

  it("denies a GERANT dashboard request outside the authorized store scope", async () => {
    const manager=await signedPrincipal("GERANT",["A1"]);
    const request=await signedWorkerRequest(manager.pair,manager.deviceId,manager.token,
      "/v1/finance/dashboard-report",{storeIds:["A2"]});
    const response=await worker.fetch(request,{DB:db,FANEVA_ENVIRONMENT:"staging"});
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({error:"STORE_ACCESS_DENIED"});
  });

});