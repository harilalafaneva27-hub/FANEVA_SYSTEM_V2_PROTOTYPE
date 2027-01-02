import { applyBusinessSale } from "./business_transactions";
import { applyBusinessTransfer, applyBusinessDebtPayment } from "./business_transfer_debt";
import { parseBusinessMutationEnvelope, type BusinessMutationInput } from "./business_handlers";
import { sha256Hex } from "./crypto";

interface SyncEnv { DB: D1Database; FANEVA_ENVIRONMENT: string }
interface SessionContext { principalId: string; deviceId: string; role: "ADMIN" | "GERANT" | "VENDEUR"; storeIds: string[] }
type JsonObject = Record<string, unknown>;
const STORE_IDS = new Set(["A1", "A2", "A3", "A4", "A5"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function object(value: unknown): value is JsonObject { return typeof value === "object" && value !== null && !Array.isArray(value); }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (object(value)) return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  return JSON.stringify(value) ?? "null";
}
export function isMGA(value: unknown, allowZero = true): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1) && value <= Number.MAX_SAFE_INTEGER;
}
function text(value: unknown, max: number): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= max; }
function id(prefix: string): string { return prefix + crypto.randomUUID().replace(/-/g, ""); }
export function trustedMutationScopeJson(m: Mutation, s: SessionContext): string | null {
  // Readback scope is the writer's authorization snapshot, not the global
  // event fan-out scope. PRODUCT/CUSTOMER events still fan out to A1-A5.
  if (m.entityType === "PRODUCT" || m.entityType === "CUSTOMER")
    return JSON.stringify([...s.storeIds].filter(store => STORE_IDS.has(store)).sort());
  if ((m.entityType === "STOCK" || m.entityType === "CUSTOMER_ACCOUNT") &&
      typeof m.storeId === "string" && STORE_IDS.has(m.storeId) && s.storeIds.includes(m.storeId))
    return JSON.stringify([m.storeId]);
  return null;
}
interface Mutation { mutationId?: string; idempotencyKey: string; entityType: "PRODUCT" | "CUSTOMER" | "CUSTOMER_ACCOUNT" | "STOCK"; action: "UPSERT" | "SET"; entityId: string; expectedVersion: number; storeId?: string; payload: JsonObject }
export function parseMutation(value: unknown): Mutation | null {
  if (!object(value) || typeof value.idempotencyKey !== "string" || !UUID.test(value.idempotencyKey) ||
      !["PRODUCT", "CUSTOMER", "CUSTOMER_ACCOUNT", "STOCK"].includes(String(value.entityType)) ||
      !["UPSERT", "SET"].includes(String(value.action)) || typeof value.entityId !== "string" ||
      !UUID.test(value.entityId) || !Number.isSafeInteger(value.expectedVersion) || Number(value.expectedVersion) < 0 || Number(value.expectedVersion) >= Number.MAX_SAFE_INTEGER || !object(value.payload)) return null;
  if (value.mutationId !== undefined && (typeof value.mutationId !== "string" || !UUID.test(value.mutationId))) return null;
  if ((value.entityType === "STOCK" || value.entityType === "CUSTOMER_ACCOUNT") && (typeof value.storeId !== "string" || !STORE_IDS.has(value.storeId))) return null;
  if (value.entityType !== "STOCK" && value.entityType !== "CUSTOMER_ACCOUNT" && value.storeId !== undefined) return null;
  return value as unknown as Mutation;
}
function isResponse(value: SessionContext | Response): value is Response { return value instanceof Response; }

/** Remove fields that VENDEUR must never receive, regardless of event envelope shape. */
export function redactVendorEvent(entityType: string, source: JsonObject): JsonObject {
  const payload: JsonObject = { ...source };
  if (entityType === "SALE") {
    if (payload.saleType === "CREDIT") payload.customerRedacted = true;
    delete payload.customerId;
    delete payload.remainingMga;
  }
  if (entityType === "PRODUCT") {
    // Business PRODUCT events wrap catalog fields in payload.payload;
    // tolerate a flat legacy envelope too, and redact both locations.
    delete payload.purchasePriceMga;
    if (object(payload.payload)) {
      const product = { ...payload.payload };
      delete product.purchasePriceMga;
      payload.payload = product;
    }
  }
  return payload;
}
async function getSession(request: Request, env: SyncEnv): Promise<SessionContext | Response> {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("Authorization") ?? "");
  const deviceId = request.headers.get("X-Faneva-Device-Id") ?? "";
  if (!token || !/^dev_[a-f0-9]{64}$/.test(deviceId)) return json({ error: "SESSION_INVALID" }, 401);
  const digest = await sha256Hex(new TextEncoder().encode(token[1]));
  const now = Math.floor(Date.now() / 1000);
  const principal = await env.DB.prepare(`SELECT s.principal_id,s.device_id,p.role
    FROM auth_sessions s JOIN auth_principals p ON p.principal_id=s.principal_id
    JOIN device_registry d ON d.device_id=s.device_id
    WHERE s.token_sha256_hex=?1 AND s.device_id=?2 AND s.revoked_at IS NULL AND s.expires_at>?3
      AND s.device_key_version=d.key_version
      AND p.status='ACTIVE' AND d.status='ACTIVE'`)
    .bind(digest, deviceId, now).first<{ principal_id: string; device_id: string; role: SessionContext["role"] }>();
  if (!principal) return json({ error: "SESSION_INVALID" }, 401);
  const grants = await env.DB.prepare("SELECT store_id FROM auth_store_grants WHERE principal_id=?1 ORDER BY store_id")
    .bind(principal.principal_id).all<{ store_id: string }>();
  const storeIds = (grants.results ?? []).map(row => row.store_id);
  if (!storeIds.length || storeIds.some(store => !STORE_IDS.has(store))) return json({ error: "STORE_SCOPE_INVALID" }, 403);
  await env.DB.prepare("UPDATE auth_sessions SET last_seen_at=?1 WHERE token_sha256_hex=?2 AND revoked_at IS NULL").bind(now, digest).run();
  return { principalId: principal.principal_id, deviceId: principal.device_id, role: principal.role, storeIds };
}
async function findReplay(env: SyncEnv, session: SessionContext, mutation: Mutation, requestHash: string): Promise<JsonObject | Response | null> {
  const row = await env.DB.prepare(`SELECT request_sha256_hex,response_json FROM sync_mutations
    WHERE principal_id=?1 AND device_id=?2 AND idempotency_key=?3`)
    .bind(session.principalId, session.deviceId, mutation.idempotencyKey)
    .first<{ request_sha256_hex: string; response_json: string }>();
  if (!row) return null;
  if (row.request_sha256_hex !== requestHash) {
    return { idempotencyKey: mutation.idempotencyKey, status: "REJECTED", error: "IDEMPOTENCY_KEY_REUSED" };
  }
  try { return JSON.parse(row.response_json) as JsonObject; } catch { return json({ error: "IDEMPOTENCY_RECORD_CORRUPT" }, 500); }
}
async function buildWrite(env: SyncEnv, m: Mutation, s: SessionContext, now: number): Promise<{ write: D1PreparedStatement; storeIds: string[]; version: number; entityType: string; entityId: string; stockMovement?: D1PreparedStatement } | { error: string; status: number }> {
  const p = m.payload, nextVersion = m.expectedVersion + 1;
  if (m.entityType === "PRODUCT") {
    if (s.role === "VENDEUR") return { error: "PERMISSION_DENIED", status: 403 };
    if (m.action !== "UPSERT" || !text(p.productCode, 64) || !text(p.name, 160) || !isMGA(p.sellingPriceMga) || !isMGA(p.purchasePriceMga) ||
        (p.category !== undefined && typeof p.category !== "string") || (p.isActive !== undefined && typeof p.isActive !== "boolean")) return { error: "PRODUCT_PAYLOAD_INVALID", status: 400 };
    const active = p.isActive === undefined ? 1 : p.isActive ? 1 : 0;
    const write = m.expectedVersion === 0
      ? env.DB.prepare(`INSERT INTO business_products(product_id,product_code,name,category,purchase_price_mga,selling_price_mga,is_active,version,created_at,updated_at)
          VALUES(?1,?2,?3,?4,?5,?6,?7,1,?8,?8)`)
        .bind(m.entityId,p.productCode,p.name,(p.category as string | undefined) ?? "",p.purchasePriceMga,p.sellingPriceMga,active,now)
      : env.DB.prepare(`UPDATE business_products SET product_code=?1,name=?2,category=?3,purchase_price_mga=?4,selling_price_mga=?5,is_active=?6,version=?7,updated_at=?8
          WHERE product_id=?9 AND version=?10`)
        .bind(p.productCode,p.name,(p.category as string | undefined) ?? "",p.purchasePriceMga,p.sellingPriceMga,active,nextVersion,now,m.entityId,m.expectedVersion);
    // PRODUCT is global catalog data. Emit one event per store so devices in stores
    // outside the writer's grant set receive updates; Pull still enforces each
    // recipient's own store grants and VENDEUR redaction.
    return { write, storeIds: [...STORE_IDS], version: nextVersion, entityType: "PRODUCT", entityId: m.entityId };
  }
  if (m.entityType === "CUSTOMER") {
    if (s.role === "VENDEUR") return { error: "PERMISSION_DENIED", status: 403 };
    if (m.action !== "UPSERT" || !text(p.displayName,160) ||
        (p.phone !== undefined && typeof p.phone !== "string") || (p.address !== undefined && typeof p.address !== "string") ||
        Object.keys(p).some(key => !["displayName","phone","address"].includes(key))) return { error: "CUSTOMER_PAYLOAD_INVALID", status: 400 };
    const write = m.expectedVersion === 0
      ? env.DB.prepare(`INSERT INTO business_customers(customer_id,display_name,phone,address,credit_limit_mga,version,created_at,updated_at)
          VALUES(?1,?2,?3,?4,0,1,?5,?5)`)
        .bind(m.entityId,p.displayName,(p.phone as string | undefined) ?? "",(p.address as string | undefined) ?? "",now)
      : env.DB.prepare(`UPDATE business_customers SET display_name=?1,phone=?2,address=?3,version=?4,updated_at=?5
          WHERE customer_id=?6 AND version=?7`)
        .bind(p.displayName,(p.phone as string | undefined) ?? "",(p.address as string | undefined) ?? "",nextVersion,now,m.entityId,m.expectedVersion);
    // CUSTOMER is a global identity, while visibility is narrowed by Pull to
    // stores with a customer-store account. Fan out the event to all stores so
    // later account assignment can expose the latest customer projection.
    return { write, storeIds: [...STORE_IDS], version: nextVersion, entityType: "CUSTOMER", entityId: m.entityId };
  }
  if (m.entityType === "CUSTOMER_ACCOUNT") {
    const store = m.storeId!;
    if (s.role !== "ADMIN") return { error: "PERMISSION_DENIED", status: 403 };
    if (!s.storeIds.includes(store)) return { error: "STORE_ACCESS_DENIED", status: 403 };
    if (m.action !== "UPSERT" || !isMGA(p.creditLimitMga) ||
        (p.status !== undefined && !["ACTIVE","INACTIVE"].includes(String(p.status))) ||
        Object.keys(p).some(key => !["creditLimitMga","status"].includes(key))) return { error: "CUSTOMER_ACCOUNT_PAYLOAD_INVALID", status: 400 };
    const customer = await env.DB.prepare("SELECT customer_id FROM business_customers WHERE customer_id=?1")
      .bind(m.entityId).first<{customer_id:string}>();
    if (!customer) return { error: "CUSTOMER_NOT_FOUND", status: 404 };
    const status = (p.status as string | undefined) ?? "ACTIVE";
    const write = m.expectedVersion === 0
      ? env.DB.prepare(`INSERT INTO business_customer_store_accounts(customer_id,store_id,credit_limit_mga,status,version,created_at,updated_at)
          VALUES(?1,?2,?3,?4,1,?5,?5)`).bind(m.entityId,store,p.creditLimitMga,status,now)
      : env.DB.prepare(`UPDATE business_customer_store_accounts SET credit_limit_mga=?1,status=?2,version=?3,updated_at=?4
          WHERE customer_id=?5 AND store_id=?6 AND version=?7`).bind(p.creditLimitMga,status,nextVersion,now,m.entityId,store,m.expectedVersion);
    return { write, storeIds: [store], version: nextVersion, entityType: "CUSTOMER_ACCOUNT", entityId: m.entityId };
  }
  const store = m.storeId!;
  if (s.role === "VENDEUR") return { error: "PERMISSION_DENIED", status: 403 };
  if (!s.storeIds.includes(store)) return { error: "STORE_ACCESS_DENIED", status: 403 };
  if (m.action !== "SET" || p.productId !== m.entityId || !isMGA(p.quantity) || p.quantity > 2147483647) return { error: "STOCK_PAYLOAD_INVALID", status: 400 };
  const current = m.expectedVersion === 0 ? null : await env.DB.prepare("SELECT quantity FROM business_stock WHERE store_id=?1 AND product_id=?2 AND version=?3")
    .bind(store,m.entityId,m.expectedVersion).first<{ quantity: number }>();
  if (m.expectedVersion > 0 && !current) return { error: "VERSION_CONFLICT", status: 409 };
  const delta = Number(p.quantity) - Number(current?.quantity ?? 0);
  const write = m.expectedVersion === 0
    ? env.DB.prepare("INSERT INTO business_stock(store_id,product_id,quantity,version,updated_at) VALUES(?1,?2,?3,1,?4)")
      .bind(store,m.entityId,p.quantity,now)
    : env.DB.prepare("UPDATE business_stock SET quantity=?1,version=?2,updated_at=?3 WHERE store_id=?4 AND product_id=?5 AND version=?6")
      .bind(p.quantity,nextVersion,now,store,m.entityId,m.expectedVersion);
  const movement = delta === 0 ? undefined : env.DB.prepare(`INSERT INTO business_stock_movements(movement_id,store_id,product_id,movement_type,quantity_delta,reference_id,actor_principal_id,created_at)
    SELECT ?1,?2,?3,'ADJUSTMENT',?4,?5,?6,?7 WHERE changes()=1`)
    .bind(id("mov_"),store,m.entityId,delta,m.idempotencyKey,s.principalId,now);
  return { write, storeIds: [store], version: nextVersion, entityType: "STOCK", entityId: m.entityId, stockMovement: movement };
}
async function recordResult(env: SyncEnv, s: SessionContext, m: Mutation, hash: string, result: JsonObject, status: "REJECTED" | "CONFLICT"): Promise<void> {
  await env.DB.prepare(`INSERT OR IGNORE INTO sync_mutations(mutation_id,idempotency_key,principal_id,device_id,request_sha256_hex,entity_type,action,status,response_json,store_scope_json,created_at)
    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`)
    .bind(id("mut_"),m.idempotencyKey,s.principalId,s.deviceId,hash,m.entityType,m.action,status,JSON.stringify(result),trustedMutationScopeJson(m,s),Math.floor(Date.now()/1000)).run();
}
export function isReadbackScopeAuthorized(scopeJson: string | null, grants: string[]): boolean {
  if (!scopeJson) return false;
  let scope: unknown;
  try { scope = JSON.parse(scopeJson); } catch { return false; }
  if (!Array.isArray(scope) || scope.length < 1 || scope.length > 5 ||
      scope.some(store => typeof store !== "string" || !STORE_IDS.has(store)) ||
      new Set(scope).size !== scope.length ||
      scope.some((store, i) => i > 0 && String(scope[i - 1]) >= String(store)) ||
      scope.some(store => !grants.includes(store))) return false;
  return true;
}

export async function syncMutationReadback(request: Request, env: SyncEnv): Promise<Response> {
  const session = await getSession(request, env);
  if (isResponse(session)) return session;
  if (session.role !== "ADMIN") return json({ error: "ADMIN_REQUIRED" }, 403);
  let input: unknown;
  try { input = await request.json(); } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  if (!object(input) || Object.keys(input).some(key => key !== "originalDeviceId" && key !== "idempotencyKey") ||
      typeof input.originalDeviceId !== "string" || !/^dev_[a-f0-9]{64}$/.test(input.originalDeviceId) ||
      typeof input.idempotencyKey !== "string" || !UUID.test(input.idempotencyKey)) {
    return json({ error: "READBACK_REQUEST_INVALID" }, 400);
  }
  const row = await env.DB.prepare(`SELECT entity_type,action,status,response_json,store_scope_json,created_at
    FROM sync_mutations
    WHERE principal_id=?1 AND device_id=?2 AND idempotency_key=?3`)
    .bind(session.principalId, input.originalDeviceId, input.idempotencyKey)
    .first<{ entity_type: string; action: string; status: string; response_json: string; store_scope_json: string | null; created_at: number }>();
  // Missing, legacy, malformed, or untrusted scope is intentionally indistinguishable.
  if (!row || !row.store_scope_json) return json({ error: "MUTATION_READBACK_UNAVAILABLE" }, 404);
  if (!isReadbackScopeAuthorized(row.store_scope_json, session.storeIds))
    return json({ error: "MUTATION_READBACK_UNAVAILABLE" }, 404);
  if (!["APPLIED", "REJECTED", "CONFLICT"].includes(row.status)) return json({ error: "MUTATION_READBACK_UNAVAILABLE" }, 404);
  let result: unknown;
  try { result = JSON.parse(row.response_json); } catch { return json({ error: "MUTATION_READBACK_UNAVAILABLE" }, 404); }
  if (!object(result)) return json({ error: "MUTATION_READBACK_UNAVAILABLE" }, 404);
  // Project a strict allowlist. Never echo arbitrary stored JSON (including a
  // payload field) from the idempotency ledger into the readback response.
  const safeResult: JsonObject = { idempotencyKey: input.idempotencyKey, status: row.status };
  for (const key of ["error", "entityId"] as const) {
    const value = result[key];
    if (typeof value === "string" && value.length <= 128) safeResult[key] = value;
  }
  for (const key of ["version", "serverCursor", "serverVersion", "sourceVersion", "destinationVersion"] as const) {
    const value = result[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) safeResult[key] = value;
  }
  return json({ idempotencyKey: input.idempotencyKey, entityType: row.entity_type,
    action: row.action, status: row.status, result: safeResult, createdAt: row.created_at });
}

export async function syncPush(request: Request, env: SyncEnv): Promise<Response> {
  const session = await getSession(request,env); if (isResponse(session)) return session;
  let input: { protocolVersion?: unknown; mutations?: unknown };
  try { input = await request.json() as typeof input; } catch { return json({error:"REQUEST_INVALID"},400); }
  if (input.protocolVersion !== 1 || !Array.isArray(input.mutations) || input.mutations.length < 1 || input.mutations.length > 50) return json({error:"SYNC_ENVELOPE_INVALID"},400);
  // Preflight every business envelope before processing the first mutation. This
  // prevents a malformed later item from producing a partially-applied batch.
  for (const raw of input.mutations) {
    if (object(raw) && ["SALE", "TRANSFER", "DEBT_PAYMENT"].includes(String(raw.entityType)) &&
        !parseBusinessMutationEnvelope(raw)) {
      return json({ error: "BUSINESS_MUTATION_ENVELOPE_INVALID" }, 400);
    }
  }
  const results: JsonObject[] = [];
  for (const raw of input.mutations) {
    if (object(raw) && ["SALE", "TRANSFER", "DEBT_PAYMENT"].includes(String(raw.entityType))) {
      const businessMutation = parseBusinessMutationEnvelope(raw)!;
      if (businessMutation.entityType === "SALE") {
        results.push(await applyBusinessSale(env, session, businessMutation, Math.floor(Date.now() / 1000)));
      } else if (businessMutation.entityType === "TRANSFER") {
        results.push(await applyBusinessTransfer(env, session, businessMutation, Math.floor(Date.now() / 1000)));
      } else {
        results.push(await applyBusinessDebtPayment(env, session, businessMutation, Math.floor(Date.now() / 1000)));
      }
      continue;
    }
    const m = parseMutation(raw);
    if (!m) { results.push({status:"REJECTED",error:"MUTATION_INVALID"}); continue; }
    const hash = await sha256Hex(new TextEncoder().encode(canonical(m)));
    const replay = await findReplay(env,session,m,hash);
    if (replay instanceof Response) return replay;
    if (replay) { results.push({...replay,replayed:true}); continue; }
    const built = await buildWrite(env,m,session,Math.floor(Date.now()/1000));
    if ("error" in built) {
      const result: JsonObject = {idempotencyKey:m.idempotencyKey,status:built.error==="VERSION_CONFLICT"?"CONFLICT":"REJECTED",error:built.error};
      await recordResult(env,session,m,hash,result,built.error==="VERSION_CONFLICT"?"CONFLICT":"REJECTED");
      results.push(result); continue;
    }
    const eventIds = built.storeIds.map(() => id("evt_"));
    const statements: D1PreparedStatement[] = [built.write];
    if (built.stockMovement) statements.push(built.stockMovement);
    for (let i=0;i<built.storeIds.length;i++) {
      const eventPayload = m.entityType === "PRODUCT"
        ? {productCode:m.payload.productCode,name:m.payload.name,category:m.payload.category ?? "",purchasePriceMga:m.payload.purchasePriceMga,sellingPriceMga:m.payload.sellingPriceMga,isActive:m.payload.isActive ?? true}
        : m.entityType === "CUSTOMER"
          ? {displayName:m.payload.displayName,phone:m.payload.phone ?? "",address:m.payload.address ?? ""}
          : m.entityType === "CUSTOMER_ACCOUNT"
            ? {customerId:m.entityId,storeId:m.storeId,creditLimitMga:m.payload.creditLimitMga,status:m.payload.status ?? "ACTIVE"}
            : m.payload;
      const payload = {
        entityId:built.entityId,version:built.version,actorPrincipalId:session.principalId,
        mutationId:m.mutationId ?? m.idempotencyKey,idempotencyKey:m.idempotencyKey,payload:eventPayload
      };
      statements.push(env.DB.prepare(`INSERT INTO sync_events(event_id,store_id,entity_type,entity_id,event_type,payload_json,created_at)
        SELECT ?1,?2,?3,?4,'UPSERT',?5,?6 WHERE changes()=1`)
        .bind(eventIds[i],built.storeIds[i],built.entityType,built.entityId,JSON.stringify(payload),Math.floor(Date.now()/1000)));
    }
    const responseJson = JSON.stringify({idempotencyKey:m.idempotencyKey,status:"APPLIED",entityId:built.entityId,version:built.version});
    statements.push(env.DB.prepare(`INSERT INTO sync_mutations(mutation_id,idempotency_key,principal_id,device_id,request_sha256_hex,entity_type,action,status,response_json,server_cursor,store_scope_json,created_at)
      SELECT ?,?,?,?,?,?,?,'APPLIED',json_set(?,'$.serverCursor',(SELECT MAX(cursor) FROM sync_events WHERE event_id IN (${eventIds.map(()=>"?").join(",")}))),
        (SELECT MAX(cursor) FROM sync_events WHERE event_id IN (${eventIds.map(()=>"?").join(",")})),?,?
      WHERE EXISTS(SELECT 1 FROM sync_events WHERE event_id IN (${eventIds.map(()=>"?").join(",")}))`)
      .bind(id("mut_"),m.idempotencyKey,session.principalId,session.deviceId,hash,m.entityType,m.action,responseJson,...eventIds,...eventIds,trustedMutationScopeJson(m,session),Math.floor(Date.now()/1000),...eventIds));
    try {
      const batch = await env.DB.batch(statements);
      const applied = (batch[0]?.meta.changes ?? 0) === 1 && (batch[batch.length-1]?.meta.changes ?? 0) === 1;
      if (applied) {
        const stored = await env.DB.prepare("SELECT response_json FROM sync_mutations WHERE principal_id=?1 AND device_id=?2 AND idempotency_key=?3")
          .bind(session.principalId,session.deviceId,m.idempotencyKey).first<{response_json:string}>();
        results.push(stored ? JSON.parse(stored.response_json) as JsonObject : {idempotencyKey:m.idempotencyKey,status:"APPLIED",entityId:m.entityId,version:built.version});
      } else {
        const concurrentReplay = await findReplay(env,session,m,hash);
        if (concurrentReplay instanceof Response) return concurrentReplay;
        if (concurrentReplay) { results.push({...concurrentReplay,replayed:true}); continue; }
        const result: JsonObject = {idempotencyKey:m.idempotencyKey,status:"CONFLICT",error:"VERSION_CONFLICT"};
        const versionRow = m.entityType==="STOCK"
          ? await env.DB.prepare("SELECT version FROM business_stock WHERE store_id=?1 AND product_id=?2").bind(m.storeId,m.entityId).first<{version:number}>()
          : m.entityType==="CUSTOMER_ACCOUNT"
            ? await env.DB.prepare("SELECT version FROM business_customer_store_accounts WHERE customer_id=?1 AND store_id=?2").bind(m.entityId,m.storeId).first<{version:number}>()
            : await env.DB.prepare(m.entityType==="PRODUCT"?"SELECT version FROM business_products WHERE product_id=?1":"SELECT version FROM business_customers WHERE customer_id=?1").bind(m.entityId).first<{version:number}>();
        const serverVersion = versionRow?.version ?? 0;
        if (serverVersion === m.expectedVersion) {
          throw new Error("SYNC_D1_WRITE_NOT_APPLIED");
        }
        result.serverVersion = serverVersion;
        await recordResult(env,session,m,hash,result,"CONFLICT");
        results.push(result);
      }
    } catch (error) {
      const replayAfterRace = await findReplay(env,session,m,hash);
      if (replayAfterRace instanceof Response) return replayAfterRace;
      if (replayAfterRace) {
        results.push({...replayAfterRace,replayed:true});
      } else {
        const versionRow = m.entityType==="STOCK"
          ? await env.DB.prepare("SELECT version FROM business_stock WHERE store_id=?1 AND product_id=?2").bind(m.storeId,m.entityId).first<{version:number}>()
          : m.entityType==="CUSTOMER_ACCOUNT"
            ? await env.DB.prepare("SELECT version FROM business_customer_store_accounts WHERE customer_id=?1 AND store_id=?2").bind(m.entityId,m.storeId).first<{version:number}>()
            : await env.DB.prepare(m.entityType==="PRODUCT"?"SELECT version FROM business_products WHERE product_id=?1":"SELECT version FROM business_customers WHERE customer_id=?1").bind(m.entityId).first<{version:number}>();
        const serverVersion = versionRow?.version ?? 0;
        if (serverVersion === m.expectedVersion) {
          // Infrastructure/constraint failures with unchanged optimistic version
          // must remain retryable; never persist a false terminal CONFLICT.
          throw error;
        }
        const result: JsonObject = {idempotencyKey:m.idempotencyKey,status:"CONFLICT",error:"VERSION_CONFLICT",serverVersion};
        await recordResult(env,session,m,hash,result,"CONFLICT");
        results.push(result);
      }
    }
  }
  return json({protocolVersion:1,results});
}
export async function syncPull(request: Request, env: SyncEnv): Promise<Response> {
  const session = await getSession(request,env); if (isResponse(session)) return session;
  let input: {afterCursor?:unknown;throughCursor?:unknown;limit?:unknown;storeId?:unknown};
  try { input=await request.json() as typeof input; } catch { return json({error:"REQUEST_INVALID"},400); }
  const after=input.afterCursor===undefined?0:input.afterCursor, limit=input.limit===undefined?100:input.limit;
  if (!Number.isSafeInteger(after)||Number(after)<0||!Number.isSafeInteger(limit)||Number(limit)<1||Number(limit)>200) return json({error:"CURSOR_OR_LIMIT_INVALID"},400);
  const stores=typeof input.storeId==="string"?[input.storeId]:session.storeIds;
  if (!stores.length||stores.some(x=>!STORE_IDS.has(x)||!session.storeIds.includes(x))) return json({error:"STORE_ACCESS_DENIED"},403);
  const highRow=await env.DB.prepare("SELECT COALESCE(MAX(cursor),0) AS high_watermark FROM sync_events").first<{high_watermark:number}>();
  const currentHigh=Number(highRow?.high_watermark??0);
  if (Number(after)>currentHigh) return json({error:"CURSOR_AHEAD_OF_SERVER",serverCursor:currentHigh},409);
  const through=input.throughCursor===undefined?currentHigh:input.throughCursor;
  if (!Number.isSafeInteger(through)||Number(through)<Number(after)||Number(through)>currentHigh) {
    return json({error:"PULL_WATERMARK_INVALID",serverCursor:currentHigh},409);
  }
  const vendorClause=session.role==="VENDEUR"
    ? " AND entity_type NOT IN ('CUSTOMER','CUSTOMER_ACCOUNT','DEBT_PAYMENT','TRANSFER') AND (entity_type <> 'SALE' OR json_extract(payload_json,'$.actorPrincipalId')=? )"
    : "";
  const customerScopeClause=session.role==="ADMIN" ? "" : " AND (entity_type <> ? OR EXISTS (SELECT 1 FROM business_customer_store_accounts a WHERE a.customer_id=sync_events.entity_id AND a.store_id=sync_events.store_id AND a.status='ACTIVE'))";
  const bindings: unknown[]=[Number(after),Number(through),...stores];
  if(session.role==="VENDEUR") bindings.push(session.principalId);
  if(session.role!=="ADMIN") bindings.push("CUSTOMER");
  bindings.push(Number(limit));
  const page=await env.DB.prepare(`SELECT cursor,event_id,store_id,entity_type,entity_id,event_type,payload_json,created_at
    FROM sync_events WHERE cursor>? AND cursor<=? AND store_id IN (${stores.map(()=>"?").join(",")})${vendorClause}${customerScopeClause}
    ORDER BY cursor ASC LIMIT ?`).bind(...bindings).all<{
      cursor:number;event_id:string;store_id:string;entity_type:string;entity_id:string;event_type:string;payload_json:string;created_at:number;
    }>();
  const rows=page.results??[];
  const next=rows.length===Number(limit)?rows[rows.length-1].cursor:Number(through);
  return json({protocolVersion:1,events:rows.map(row=>{
    const storedPayload=JSON.parse(row.payload_json) as JsonObject;
    const payload=session.role==="VENDEUR"
      ? redactVendorEvent(row.entity_type,storedPayload)
      : storedPayload;
    return {cursor:row.cursor,eventId:row.event_id,storeId:row.store_id,entityType:row.entity_type,
      entityId:row.entity_id,eventType:row.event_type,payload,createdAt:row.created_at};
  }),nextCursor:next,highWatermark:Number(through),hasMore:rows.length===Number(limit)});
}
export interface BootstrapSnapshot {
  cursor: number;
  products: unknown[];
  customers: unknown[];
  stocks: unknown[];
}

/** Read the watermark and every bootstrap projection in one atomic D1 batch. */
export async function readBootstrapSnapshot(env: SyncEnv, role: SessionContext["role"], stores: string[]): Promise<BootstrapSnapshot> {
  const productQuery = role==="VENDEUR"
    ? env.DB.prepare("SELECT product_id,product_code,name,category,selling_price_mga,is_active,version,updated_at FROM business_products ORDER BY product_code")
    : env.DB.prepare("SELECT product_id,product_code,name,category,purchase_price_mga,selling_price_mga,is_active,version,updated_at FROM business_products ORDER BY product_code");
  const customerQuery = role==="VENDEUR"
    ? env.DB.prepare("SELECT customer_id,display_name,phone,address,0 AS credit_limit_mga,version,updated_at,0 AS current_debt_mga,NULL AS store_id FROM business_customers WHERE 1=0")
    : env.DB.prepare("SELECT c.customer_id,c.display_name,c.phone,c.address,COALESCE(a.credit_limit_mga,0) AS credit_limit_mga,c.version,c.updated_at,COALESCE(b.current_debt_mga,0) AS current_debt_mga,a.store_id,a.status AS account_status,a.version AS account_version FROM business_customers c LEFT JOIN business_customer_store_accounts a ON a.customer_id=c.customer_id AND a.store_id IN (" + stores.map(()=>"?").join(",") + ") LEFT JOIN business_customer_store_balances b ON b.customer_id=a.customer_id AND b.store_id=a.store_id WHERE (a.status=? OR ?=?) OR (?=? AND a.customer_id IS NULL) ORDER BY a.store_id,c.display_name").bind(...stores,"ACTIVE",role,"ADMIN",role,"ADMIN");
  const stockQuery = env.DB.prepare(`SELECT store_id,product_id,quantity,version,updated_at FROM business_stock
    WHERE store_id IN (${stores.map(()=>"?").join(",")}) ORDER BY store_id,product_id`).bind(...stores);
  const [highResult, productResult, customerResult, stockResult] = await env.DB.batch([
    env.DB.prepare("SELECT COALESCE(MAX(cursor),0) AS cursor FROM sync_events"),
    productQuery,
    customerQuery,
    stockQuery,
  ]);
  return {
    cursor: Number((highResult.results?.[0] as {cursor?:number} | undefined)?.cursor ?? 0),
    products: productResult.results ?? [],
    customers: customerResult.results ?? [],
    stocks: stockResult.results ?? [],
  };
}
export async function syncBootstrap(request: Request, env: SyncEnv): Promise<Response> {
  const session=await getSession(request,env); if(isResponse(session))return session;
  let input:{storeId?:unknown};try{input=await request.json() as typeof input;}catch{return json({error:"REQUEST_INVALID"},400);}
  const stores=typeof input.storeId==="string"?[input.storeId]:session.storeIds;
  if(!stores.length||stores.some(x=>!STORE_IDS.has(x)||!session.storeIds.includes(x)))return json({error:"STORE_ACCESS_DENIED"},403);
  const snapshot = await readBootstrapSnapshot(env, session.role, stores);
  const cursor = snapshot.cursor;
  const products = snapshot.products;
  const customers = snapshot.customers;
  const stocks = snapshot.stocks;
  return json({protocolVersion:1,snapshot:{products,customers,stocks},cursor,storeIds:stores});
}

/** ADMIN-only account administration. Account type is immutable after creation. */
export async function manageFinancialAccount(request: Request, env: SyncEnv): Promise<Response> {
  const session = await getSession(request, env);
  if (isResponse(session)) return session;
  if (session.role !== "ADMIN") return json({ error: "ADMIN_REQUIRED" }, 403);
  let input: unknown;
  try { input = await request.json(); } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  if (!object(input) || Object.keys(input).some(k => !["action","accountId","storeId","accountType","accountName","expectedVersion"].includes(k)))
    return json({ error: "FINANCIAL_ACCOUNT_REQUEST_INVALID" }, 400);
  const action = input.action;
  const accountId = input.accountId;
  const storeId = input.storeId;
  if (typeof storeId !== "string" || !STORE_IDS.has(storeId) || !session.storeIds.includes(storeId))
    return json({ error: "STORE_ACCESS_DENIED" }, 403);
  if (typeof accountId !== "string" || !UUID.test(accountId))
    return json({ error: "FINANCIAL_ACCOUNT_ID_INVALID" }, 400);
  const now = Math.floor(Date.now() / 1000);
  if (action === "CREATE") {
    const types = ["CASH","MVOLA","ORANGE_MONEY","AIRTEL_MONEY","BANK","OTHER"];
    if (input.expectedVersion !== 0 || typeof input.accountType !== "string" || !types.includes(input.accountType) ||
        !text(input.accountName,120) || input.accountName.trim().length > 120)
      return json({ error: "FINANCIAL_ACCOUNT_PAYLOAD_INVALID" }, 400);
    const prior = await env.DB.prepare(`SELECT store_id,account_type,account_name,opening_balance_status,version
      FROM financial_accounts WHERE account_id=?1`).bind(accountId)
      .first<{store_id:string;account_type:string;account_name:string;opening_balance_status:string;version:number}>();
    if (prior) {
      if (prior.store_id===storeId && prior.account_type===input.accountType &&
          prior.account_name===input.accountName.trim())
        return json({status:"CREATED",accountId,storeId,openingBalanceStatus:prior.opening_balance_status,
          version:prior.version,replayed:true},201);
      return json({error:"FINANCIAL_ACCOUNT_CREATE_CONFLICT"},409);
    }
    try {
      await env.DB.prepare(`INSERT INTO financial_accounts
        (account_id,store_id,account_type,account_name,status,opening_balance_status,opening_balance_mga,created_by,created_at,updated_at,version)
        VALUES(?1,?2,?3,?4,'ACTIVE','PENDING_ADMIN',0,?5,?6,?6,1)`)
        .bind(accountId,storeId,input.accountType,input.accountName.trim(),session.principalId,now).run();
    } catch {
      return json({ error: "FINANCIAL_ACCOUNT_CREATE_CONFLICT" }, 409);
    }
    return json({ status: "CREATED", accountId, storeId, openingBalanceStatus: "PENDING_ADMIN", version: 1 }, 201);
  }
  if (action !== "RENAME" && action !== "DEACTIVATE")
    return json({ error: "FINANCIAL_ACCOUNT_ACTION_INVALID" }, 400);
  if (!Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) < 1)
    return json({ error: "FINANCIAL_ACCOUNT_VERSION_INVALID" }, 400);
  if (action === "RENAME" && (!text(input.accountName,120) || input.accountName.trim().length > 120))
    return json({ error: "FINANCIAL_ACCOUNT_NAME_INVALID" }, 400);
  const existing = await env.DB.prepare(`SELECT status,version FROM financial_accounts
    WHERE account_id=?1 AND store_id=?2`).bind(accountId,storeId)
    .first<{status:string;version:number}>();
  if (!existing) return json({ error: "FINANCIAL_ACCOUNT_NOT_FOUND" }, 404);
  if (existing.version !== input.expectedVersion) return json({ error: "VERSION_CONFLICT" }, 409);
  if (action === "DEACTIVATE" && existing.status === "INACTIVE")
    return json({ error: "FINANCIAL_ACCOUNT_ALREADY_INACTIVE" }, 409);
  const result = action === "RENAME"
    ? await env.DB.prepare(`UPDATE financial_accounts SET account_name=?1,version=version+1,updated_at=?2
        WHERE account_id=?3 AND store_id=?4 AND version=?5`)
        .bind((input.accountName as string).trim(),now,accountId,storeId,input.expectedVersion).run()
    : await env.DB.prepare(`UPDATE financial_accounts SET status='INACTIVE',version=version+1,updated_at=?1
        WHERE account_id=?2 AND store_id=?3 AND version=?4 AND status='ACTIVE'`)
        .bind(now,accountId,storeId,input.expectedVersion).run();
  if ((result.meta.changes ?? 0) !== 1) return json({ error: "VERSION_CONFLICT" }, 409);
  return json({ status: action === "RENAME" ? "UPDATED" : "DEACTIVATED",
    accountId, storeId, version: Number(input.expectedVersion) + 1 });
}

/** ADMIN-only atomic deletion of two accounts and their sole internal transfer pair. */
export async function deleteFinancialAccountTransferPair(request: Request, env: SyncEnv): Promise<Response> {
  const session = await getSession(request, env);
  if (isResponse(session)) return session;
  if (session.role !== "ADMIN") return json({ error: "ADMIN_REQUIRED" }, 403);
  let input: unknown;
  try { input = await request.json(); } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  const allowed = ["storeId","transferId","sourceAccountId","destinationAccountId",
    "expectedSourceVersion","expectedDestinationVersion","reason","confirmation"];
  if (!object(input) || Object.keys(input).some(k => !allowed.includes(k)) ||
      typeof input.storeId !== "string" || !STORE_IDS.has(input.storeId) ||
      typeof input.transferId !== "string" || !UUID.test(input.transferId) ||
      typeof input.sourceAccountId !== "string" || !UUID.test(input.sourceAccountId) ||
      typeof input.destinationAccountId !== "string" || !UUID.test(input.destinationAccountId) ||
      input.sourceAccountId === input.destinationAccountId ||
      !Number.isSafeInteger(input.expectedSourceVersion) || Number(input.expectedSourceVersion) < 1 ||
      !Number.isSafeInteger(input.expectedDestinationVersion) || Number(input.expectedDestinationVersion) < 1 ||
      !text(input.reason, 500) || input.reason.trim().length < 5 ||
      input.confirmation !== "DELETE_TRANSFER_PAIR_AND_ACCOUNTS") {
    return json({ error: "FINANCIAL_ACCOUNT_PAIR_DELETE_PAYLOAD_INVALID" }, 400);
  }
  const storeId = input.storeId;
  const sourceId = input.sourceAccountId;
  const destinationId = input.destinationAccountId;
  const transferId = input.transferId;
  if (!session.storeIds.includes(storeId)) return json({ error: "STORE_ACCESS_DENIED" }, 403);

  const accounts = await env.DB.prepare(`SELECT account_id,store_id,status,version,deleted_at
    FROM financial_accounts WHERE store_id=?1 AND account_id IN (?2,?3)`)
    .bind(storeId, sourceId, destinationId).all<{account_id:string;store_id:string;status:string;version:number;deleted_at:number|null}>();
  const rows = accounts.results ?? [];
  const source = rows.find(row => row.account_id === sourceId);
  const destination = rows.find(row => row.account_id === destinationId);
  if (rows.length !== 2 || !source || !destination)
    return json({ error: "FINANCIAL_ACCOUNT_NOT_FOUND" }, 404);
  if (source.status !== "ACTIVE" || destination.status !== "ACTIVE" ||
      source.deleted_at !== null || destination.deleted_at !== null)
    return json({ error: "FINANCIAL_ACCOUNT_ALREADY_DELETED_OR_INACTIVE" }, 409);
  if (source.version !== input.expectedSourceVersion || destination.version !== input.expectedDestinationVersion)
    return json({ error: "VERSION_CONFLICT" }, 409);

  const transfer = await env.DB.prepare(`SELECT transaction_id,transaction_type,account_id,store_id,
      amount_mga,status,idempotency_key
    FROM financial_transactions
    WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?1
    ORDER BY transaction_type`)
    .bind(transferId).all<{transaction_id:string;transaction_type:string;account_id:string;store_id:string;
      amount_mga:number;status:string;idempotency_key:string}>();
  const pair = transfer.results ?? [];
  const outgoing = pair.find(row => row.transaction_type === "TRANSFER_OUT");
  const incoming = pair.find(row => row.transaction_type === "TRANSFER_IN");
  if (pair.length !== 2 || !outgoing || !incoming ||
      outgoing.account_id !== sourceId || incoming.account_id !== destinationId ||
      outgoing.store_id !== storeId || incoming.store_id !== storeId ||
      outgoing.amount_mga !== incoming.amount_mga || outgoing.amount_mga < 1 ||
      outgoing.status !== "CONFIRMED" || incoming.status !== "CONFIRMED" ||
      outgoing.idempotency_key !== transferId + ":OUT" ||
      incoming.idempotency_key !== transferId + ":IN") {
    return json({ error: "FINANCIAL_TRANSFER_PAIR_NOT_EXACT" }, 409);
  }

  // Keep immutable opening balances/corrections and their ledger rows. Only
  // this account pair's transfer rows may be removed; all other dependencies block.
  const dependency = await env.DB.prepare(`SELECT
    EXISTS(SELECT 1 FROM financial_transactions
      WHERE account_id IN (?1,?2) AND source_type<>'OPENING_BALANCE'
        AND NOT (source_type='ACCOUNT_TRANSFER' AND source_id=?3)) AS other_transactions,
    EXISTS(SELECT 1 FROM financial_daily_sessions WHERE account_id IN (?1,?2)) AS daily_sessions,
    EXISTS(SELECT 1 FROM financial_expenses WHERE account_id IN (?1,?2)) AS expenses,
    EXISTS(SELECT 1 FROM business_supplier_payments WHERE account_id IN (?1,?2)) AS supplier_payments,
    EXISTS(SELECT 1 FROM financial_cash_adjustments WHERE account_id IN (?1,?2)) AS cash_adjustments`)
    .bind(sourceId, destinationId, transferId)
    .first<{other_transactions:number;daily_sessions:number;expenses:number;supplier_payments:number;cash_adjustments:number}>();
  if (!dependency || Object.values(dependency).some(value => Number(value) !== 0))
    return json({ error: "FINANCIAL_ACCOUNT_HAS_PROTECTED_HISTORY" }, 409);

  const now = Math.floor(Date.now() / 1000);
  const eventId = id("evt_");
  const metadata = {
    storeId, transferId, sourceAccountId: sourceId, destinationAccountId: destinationId,
    amountMga: outgoing.amount_mga, reason: input.reason.trim(),
    deletionMode: "LOGICAL_ACCOUNTS_PHYSICAL_TRANSFER_PAIR",
  };
  const metadataJson = canonical(metadata);
  const auditHead = await env.DB.prepare(
    "SELECT last_event_hash FROM security_audit_head WHERE singleton_id=1",
  ).first<{last_event_hash:string}>();
  if (!auditHead || !/^[a-f0-9]{64}$/.test(auditHead.last_event_hash))
    return json({ error: "SECURITY_AUDIT_UNAVAILABLE" }, 503);
  const auditCanonical = JSON.stringify([
    "FANEVA-SECURITY-AUDIT", 1, eventId, "FINANCIAL_ACCOUNT_PAIR_LOGICALLY_DELETED", now,
    session.principalId, session.deviceId, null, null, "SUCCESS", metadataJson, auditHead.last_event_hash,
  ]);
  const eventHash = await sha256Hex(new TextEncoder().encode(auditCanonical));
  // The audit INSERT is the final batch guard. If the account claim or the
  // exact two-row DELETE did not complete, deliberately insert NULL into the
  // NOT NULL event_id column. D1 then aborts the whole batch, rolling back
  // account state and any partial ledger deletion instead of committing a
  // changes=0/partial-success state.
  const auditStatement = env.DB.prepare(`INSERT INTO security_audit_events
    (event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,
     request_id,outcome,metadata_json,previous_hash,event_hash)
    SELECT CASE WHEN
      (SELECT COUNT(*) FROM financial_accounts WHERE account_id IN (?8,?9)
        AND store_id=?11 AND status='INACTIVE' AND deleted_at=?2)=2
      AND NOT EXISTS (SELECT 1 FROM financial_transactions
        WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?10)
      THEN ?1 ELSE NULL END,
      'FINANCIAL_ACCOUNT_PAIR_LOGICALLY_DELETED',?2,?3,?4,NULL,NULL,'SUCCESS',?5,?6,?7`)
    .bind(eventId, now, session.principalId, session.deviceId, metadataJson,
      auditHead.last_event_hash, eventHash, sourceId, destinationId, transferId, storeId);

  try {
    const results = await env.DB.batch([
      // First claim both accounts with a guarded state transition. Recheck the
      // exact transfer pair and every protected dependency inside the batch;
      // subsequent DELETE is gated on this transition having succeeded.
      env.DB.prepare(`UPDATE financial_accounts SET status='INACTIVE',deleted_at=?1,
          deletion_reason=?2,updated_at=?1,version=version+1
        WHERE store_id=?3 AND account_id IN (?4,?5) AND status='ACTIVE' AND deleted_at IS NULL
          AND (SELECT COUNT(*) FROM financial_accounts
            WHERE store_id=?3 AND status='ACTIVE' AND deleted_at IS NULL
              AND ((account_id=?4 AND version=?6) OR (account_id=?5 AND version=?7)))=2
          AND (SELECT COUNT(*) FROM financial_transactions
            WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?8 AND store_id=?3
              AND transaction_id IN (?9,?10) AND status='CONFIRMED')=2
          AND NOT EXISTS (SELECT 1 FROM financial_transactions
            WHERE account_id IN (?4,?5) AND source_type<>'OPENING_BALANCE'
              AND NOT (source_type='ACCOUNT_TRANSFER' AND source_id=?8))
          AND NOT EXISTS (SELECT 1 FROM financial_daily_sessions WHERE account_id IN (?4,?5))
          AND NOT EXISTS (SELECT 1 FROM financial_expenses WHERE account_id IN (?4,?5))
          AND NOT EXISTS (SELECT 1 FROM business_supplier_payments WHERE account_id IN (?4,?5))
          AND NOT EXISTS (SELECT 1 FROM financial_cash_adjustments WHERE account_id IN (?4,?5))`)
        .bind(now, input.reason.trim(), storeId, sourceId, destinationId,
          input.expectedSourceVersion, input.expectedDestinationVersion,
          transferId, outgoing.transaction_id, incoming.transaction_id),
      env.DB.prepare(`DELETE FROM financial_transactions
        WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?1 AND store_id=?2
          AND transaction_id IN (?3,?4)
          AND (SELECT COUNT(*) FROM financial_accounts
            WHERE account_id IN (?5,?6) AND store_id=?2
              AND status='INACTIVE' AND deleted_at=?7)=2`)
        .bind(transferId, storeId, outgoing.transaction_id, incoming.transaction_id,
          sourceId, destinationId, now),
      auditStatement,
    ]);
    const changes = results.map(result => result.meta.changes ?? 0);
    // D1 reports changes made by INSERT triggers as part of the statement
    // count. The audit-head trigger adds one change, so the audit statement
    // legitimately reports 2 (one event row + one audit-head update).
    if (changes[0] !== 2 || changes[1] !== 2 || changes[2] < 1) {
      console.error("FINANCIAL_ACCOUNT_PAIR_DELETE_BATCH_CHANGE_MISMATCH",
        JSON.stringify({ accountClaimChanges: changes[0], transferDeleteChanges: changes[1],
          auditInsertAndTriggerChanges: changes[2] }));
      return json({ error: "FINANCIAL_ACCOUNT_PAIR_DELETE_CONFLICT" }, 409);
    }
  } catch (error) {
    console.error("FINANCIAL_ACCOUNT_PAIR_DELETE_BATCH_FAILED",
      error instanceof Error ? error.message : String(error));
    return json({ error: "FINANCIAL_ACCOUNT_PAIR_DELETE_CONFLICT" }, 409);
  }
  return json({ status: "LOGICALLY_DELETED", storeId, transferId,
    inactiveAccountIds: [sourceId, destinationId], transferRowsDeleted: 2,
    openingAndAccountingHistoryPreserved: true, auditRecorded: true });
}

/** Atomic same-store transfer between two financial accounts. */
export async function transferFinancialAccount(request: Request, env: SyncEnv): Promise<Response> {
  const session = await getSession(request, env);
  if (isResponse(session)) return session;
  if (session.role === "VENDEUR") return json({ error: "PERMISSION_DENIED" }, 403);
  let input: unknown;
  try { input = await request.json(); } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  const allowed = ["storeId","idempotencyKey","sourceAccountId","destinationAccountId","amountMga","description"];
  if (!object(input) || Object.keys(input).some(k => !allowed.includes(k)) ||
      typeof input.storeId !== "string" || !STORE_IDS.has(input.storeId) ||
      typeof input.idempotencyKey !== "string" || !UUID.test(input.idempotencyKey) ||
      typeof input.sourceAccountId !== "string" || !UUID.test(input.sourceAccountId) ||
      typeof input.destinationAccountId !== "string" || !UUID.test(input.destinationAccountId) ||
      input.sourceAccountId === input.destinationAccountId || !isMGA(input.amountMga, false) ||
      (input.description !== undefined && !text(input.description, 500))) {
    return json({ error: "FINANCIAL_TRANSFER_PAYLOAD_INVALID" }, 400);
  }
  const storeId = input.storeId;
  if (!session.storeIds.includes(storeId)) return json({ error: "STORE_ACCESS_DENIED" }, 403);
  const transferId = input.idempotencyKey;
  const sourceId = input.sourceAccountId;
  const destinationId = input.destinationAccountId;
  const amount = input.amountMga;
  const description = (input.description as string | undefined)?.trim() ?? "";
  const prior = await env.DB.prepare(`SELECT transaction_type,account_id,amount_mga,store_id,idempotency_key
    FROM financial_transactions WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?1
    ORDER BY transaction_type`)
    .bind(transferId).all<{transaction_type:string;account_id:string;amount_mga:number;store_id:string;idempotency_key:string}>();
  if ((prior.results?.length ?? 0) > 0) {
    const rows = prior.results ?? [];
    const out = rows.find(r => r.transaction_type === "TRANSFER_OUT");
    const incoming = rows.find(r => r.transaction_type === "TRANSFER_IN");
    if (rows.length === 2 && out?.account_id === sourceId && incoming?.account_id === destinationId &&
        out.amount_mga === amount && incoming.amount_mga === amount && out.store_id === storeId &&
        incoming.store_id === storeId && out.idempotency_key === transferId + ":OUT" &&
        incoming.idempotency_key === transferId + ":IN") {
      return json({ status: "APPLIED", transferId, replayed: true });
    }
    return json({ error: "IDEMPOTENCY_KEY_REUSED" }, 409);
  }
  const accounts = await env.DB.prepare(`SELECT account_id,account_type,status FROM financial_accounts
    WHERE store_id=?1 AND account_id IN (?2,?3)`)
    .bind(storeId,sourceId,destinationId).all<{account_id:string;account_type:string;status:string}>();
  const source = accounts.results?.find(a => a.account_id === sourceId);
  const destination = accounts.results?.find(a => a.account_id === destinationId);
  if (!source || !destination) return json({ error: "FINANCIAL_ACCOUNT_NOT_FOUND" }, 404);
  if (source.status !== "ACTIVE" || destination.status !== "ACTIVE")
    return json({ error: "FINANCIAL_ACCOUNT_INACTIVE" }, 409);
  const method = (kind: string): string => kind === "CASH" ? "CASH" : kind;
  const now = Math.floor(Date.now() / 1000);
  const outId = id("ft_");
  const inId = id("ft_");
  const statements = [
    env.DB.prepare(`INSERT INTO financial_transactions
      (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,payment_category,
       source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
      VALUES(?1,?2,?3,'TRANSFER_OUT','OUTFLOW',?4,?5,?5,'ACCOUNT_TRANSFER',?6,?7,?8,'CONFIRMED',?9,?10,?9)`)
      .bind(outId,storeId,sourceId,amount,method(source.account_type),transferId,transferId+":OUT",description,now,session.principalId),
    env.DB.prepare(`INSERT INTO financial_transactions
      (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,payment_category,
       source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
      VALUES(?1,?2,?3,'TRANSFER_IN','INFLOW',?4,?5,?5,'ACCOUNT_TRANSFER',?6,?7,?8,'CONFIRMED',?9,?10,?9)`)
      .bind(inId,storeId,destinationId,amount,method(destination.account_type),transferId,transferId+":IN",description,now,session.principalId),
  ];
  try {
    await env.DB.batch(statements);
  } catch (error) {
    // Keep the client response generic, but expose the database constraint name
    // in CI/runtime logs so a failed atomic batch can be diagnosed precisely.
    console.error("FINANCIAL_TRANSFER_D1_BATCH_FAILED", error instanceof Error ? error.message : String(error));
    const raced = await env.DB.prepare(`SELECT transaction_type,account_id,amount_mga,store_id,idempotency_key
      FROM financial_transactions WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?1`)
      .bind(transferId).all<{transaction_type:string;account_id:string;amount_mga:number;store_id:string;idempotency_key:string}>();
    const racedRows = raced.results ?? [];
    const racedOut = racedRows.find(r => r.transaction_type === "TRANSFER_OUT");
    const racedIn = racedRows.find(r => r.transaction_type === "TRANSFER_IN");
    if (racedRows.length === 2 && racedOut?.account_id === sourceId && racedIn?.account_id === destinationId &&
        racedOut.amount_mga === amount && racedIn.amount_mga === amount && racedOut.store_id === storeId &&
        racedIn.store_id === storeId && racedOut.idempotency_key === transferId + ":OUT" &&
        racedIn.idempotency_key === transferId + ":IN")
      return json({ status: "APPLIED", transferId, replayed: true });
    if (racedRows.length > 0) return json({ error: "IDEMPOTENCY_KEY_REUSED" }, 409);
    const balance = await env.DB.prepare("SELECT balance_mga FROM financial_account_balances WHERE account_id=?1 AND store_id=?2")
      .bind(sourceId,storeId).first<{balance_mga:number}>();
    if ((balance?.balance_mga ?? 0) < amount) return json({ error: "INSUFFICIENT_SOURCE_BALANCE", availableMga: balance?.balance_mga ?? 0 }, 409);
    return json({ error: "FINANCIAL_TRANSFER_CONFLICT" }, 409);
  }
  const confirmed = await env.DB.prepare(`SELECT COUNT(*) AS count FROM financial_transactions
    WHERE source_type='ACCOUNT_TRANSFER' AND source_id=?1 AND status='CONFIRMED'`)
    .bind(transferId).first<{count:number}>();
  if (confirmed?.count !== 2) return json({ error: "ATOMIC_COMMIT_NOT_CONFIRMED" }, 500);
  return json({ status: "APPLIED", transferId }, 201);
}

/** Read-only financial account projection. Store scope always comes from the authenticated session. */

/** Store-scoped Cash Flow dashboard and period report. Transfers/opening balances are separate from operating cash flow. */
export async function readFinancialDashboard(request: Request, env: SyncEnv): Promise<Response> {
  const session=await getSession(request,env);
  if(isResponse(session)) return session;
  if(session.role==="VENDEUR") return json({error:"PERMISSION_DENIED"},403);
  let input:unknown;
  try { input=await request.json(); } catch { return json({error:"REQUEST_INVALID"},400); }
  if(!object(input) || Object.keys(input).some(k=>!["storeIds","fromDate","toDate"].includes(k)))
    return json({error:"FINANCIAL_REPORT_QUERY_INVALID"},400);
  const stores=input.storeIds===undefined ? session.storeIds : input.storeIds;
  if(!Array.isArray(stores) || stores.length<1 || stores.length>5 ||
     stores.some(x=>typeof x!=="string" || !STORE_IDS.has(x) || !session.storeIds.includes(x)) ||
     new Set(stores).size!==stores.length)
    return json({error:"STORE_ACCESS_DENIED"},403);
  const validDate=(v:unknown):v is string => typeof v==="string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v+"T00:00:00Z")) &&
    new Date(Date.parse(v+"T00:00:00Z")).toISOString().slice(0,10)===v;
  const today=madagascarDay().date;
  const fromDate=input.fromDate===undefined ? today : input.fromDate;
  const toDate=input.toDate===undefined ? today : input.toDate;
  if(!validDate(fromDate) || !validDate(toDate) || fromDate>toDate)
    return json({error:"FINANCIAL_REPORT_DATE_RANGE_INVALID"},400);
  const dayCount=(Date.parse(toDate+"T00:00:00Z")-Date.parse(fromDate+"T00:00:00Z"))/86400000+1;
  if(dayCount>366) return json({error:"FINANCIAL_REPORT_RANGE_TOO_LARGE"},400);
  const start=Math.floor(Date.parse(fromDate+"T00:00:00Z")/1000)-10800;
  const end=Math.floor(Date.parse(toDate+"T00:00:00Z")/1000)+86400-10800;
  const slots=stores.map(()=>"?").join(",");
  const storeArgs=stores as string[];
  const accounts=await env.DB.prepare(`SELECT b.account_id,b.store_id,b.account_type,b.account_name,b.status,
      b.balance_mga,a.opening_balance_status,a.opening_balance_mga
    FROM financial_account_balances b JOIN financial_accounts a
      ON a.account_id=b.account_id AND a.store_id=b.store_id
    WHERE b.store_id IN (${slots}) ORDER BY b.store_id,b.account_type,b.account_name`)
    .bind(...storeArgs).all();
  const cashFlow=await env.DB.prepare(`SELECT store_id,
      COALESCE(SUM(CASE WHEN transaction_type IN ('SALE_RECEIPT','DEBT_PAYMENT')
        AND direction='INFLOW' THEN amount_mga ELSE 0 END),0) AS receipts_mga,
      COALESCE(SUM(CASE WHEN transaction_type IN ('EXPENSE','SUPPLIER_PAYMENT')
        AND direction='OUTFLOW' THEN amount_mga ELSE 0 END),0) AS operating_outflows_mga,
      COALESCE(SUM(CASE WHEN transaction_type='CASH_ADJUSTMENT' AND direction='INFLOW'
        THEN amount_mga ELSE 0 END),0) AS adjustments_in_mga,
      COALESCE(SUM(CASE WHEN transaction_type='CASH_ADJUSTMENT' AND direction='OUTFLOW'
        THEN amount_mga ELSE 0 END),0) AS adjustments_out_mga,
      COALESCE(SUM(CASE WHEN transaction_type='TRANSFER_IN' THEN amount_mga ELSE 0 END),0) AS transfer_in_mga,
      COALESCE(SUM(CASE WHEN transaction_type='TRANSFER_OUT' THEN amount_mga ELSE 0 END),0) AS transfer_out_mga
    FROM financial_transactions WHERE store_id IN (${slots}) AND status='CONFIRMED'
      AND occurred_at>=? AND occurred_at<? GROUP BY store_id ORDER BY store_id`)
    .bind(...storeArgs,start,end).all();
  // Preserve stored payment methods; CHEQUE and VIREMENT stay distinct within BANK.
  const paymentMethodBreakdown=await env.DB.prepare(`SELECT store_id,transaction_type,direction,
      payment_method,payment_category,COALESCE(SUM(amount_mga),0) AS amount_mga,
      COUNT(*) AS operation_count
    FROM financial_transactions WHERE store_id IN (${slots}) AND status='CONFIRMED'
      AND occurred_at>=? AND occurred_at<?
    GROUP BY store_id,transaction_type,direction,payment_method,payment_category
    ORDER BY store_id,transaction_type,direction,payment_method`)
    .bind(...storeArgs,start,end).all();
  const expenses=await env.DB.prepare(`SELECT store_id,category,COALESCE(SUM(amount_mga),0) AS amount_mga,
      COUNT(*) AS operation_count FROM financial_expenses
    WHERE store_id IN (${slots}) AND occurred_at>=? AND occurred_at<?
    GROUP BY store_id,category ORDER BY store_id,category`)
    .bind(...storeArgs,start,end).all();
  const suppliers=await env.DB.prepare(`SELECT p.store_id,
      COALESCE(SUM(p.total_mga),0) AS purchased_mga,
      COALESCE(SUM((SELECT COALESCE(SUM(sp.amount_mga),0) FROM business_supplier_payments sp
        WHERE sp.purchase_id=p.purchase_id)),0) AS paid_mga
    FROM business_purchases p WHERE p.store_id IN (${slots}) AND p.status='RECEIVED'
    GROUP BY p.store_id ORDER BY p.store_id`)
    .bind(...storeArgs).all();
  const customers=await env.DB.prepare(`SELECT store_id,COALESCE(SUM(delta_mga),0) AS receivable_mga
    FROM business_customer_ledger WHERE store_id IN (${slots}) GROUP BY store_id ORDER BY store_id`)
    .bind(...storeArgs).all();
  const closings=await env.DB.prepare(`SELECT store_id,status,COUNT(*) AS session_count
    FROM financial_daily_sessions WHERE store_id IN (${slots}) AND business_date BETWEEN ? AND ?
    GROUP BY store_id,status ORDER BY store_id,status`)
    .bind(...storeArgs,fromDate,toDate).all();
  const trend=await env.DB.prepare(`SELECT store_id,date(occurred_at,'unixepoch','+3 hours') AS business_date,
      COALESCE(SUM(CASE WHEN transaction_type IN ('SALE_RECEIPT','DEBT_PAYMENT')
        AND direction='INFLOW' THEN amount_mga ELSE 0 END),0) AS receipts_mga,
      COALESCE(SUM(CASE WHEN transaction_type IN ('EXPENSE','SUPPLIER_PAYMENT')
        AND direction='OUTFLOW' THEN amount_mga ELSE 0 END),0) AS outflows_mga
    FROM financial_transactions WHERE store_id IN (${slots}) AND status='CONFIRMED'
      AND occurred_at>=? AND occurred_at<? GROUP BY store_id,business_date ORDER BY business_date,store_id`)
    .bind(...storeArgs,start,end).all();
  return json({protocolVersion:1,timezone:MADAGASCAR_TZ,storeIds:stores,period:{fromDate,toDate},
    accounts:accounts.results??[],cashFlow:cashFlow.results??[],expenseBreakdown:expenses.results??[],
    paymentMethodBreakdown:paymentMethodBreakdown.results??[],
    supplierBalances:(suppliers.results??[]).map((x:any)=>({...x,outstanding_mga:Number(x.purchased_mga)-Number(x.paid_mga)})),
    customerReceivables:customers.results??[],dailyClosings:closings.results??[],dailyTrend:trend.results??[],
    definitions:{cashReceipts:"SALE_RECEIPT + DEBT_PAYMENT; unpaid credit sales excluded",
      operatingOutflows:"EXPENSE + SUPPLIER_PAYMENT",transfers:"reported separately; excluded from receipts and operating outflows",
      openingBalances:"excluded from period receipts"}});
}

export async function readFinancialAccounts(request: Request, env: SyncEnv): Promise<Response> {
  const session = await getSession(request, env);
  if (isResponse(session)) return session;
  if (session.role === "VENDEUR") return json({ error: "PERMISSION_DENIED" }, 403);
  let input: { storeId?: unknown };
  try { input = await request.json() as typeof input; } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  if (object(input) && Object.keys(input).some(key => key !== "storeId"))
    return json({ error: "FINANCIAL_ACCOUNT_QUERY_INVALID" }, 400);
  const stores = input.storeId === undefined ? session.storeIds :
    typeof input.storeId === "string" ? [input.storeId] : [];
  if (!stores.length || stores.some(store => !STORE_IDS.has(store) || !session.storeIds.includes(store)))
    return json({ error: "STORE_ACCESS_DENIED" }, 403);
  const result = await env.DB.prepare(`SELECT b.account_id,b.store_id,b.account_type,b.account_name,b.status,b.balance_mga,
      a.opening_balance_status,a.opening_balance_mga,a.opening_balance_reason,a.version
    FROM financial_account_balances b JOIN financial_accounts a
      ON a.account_id=b.account_id AND a.store_id=b.store_id
    WHERE b.store_id IN (${stores.map(() => "?").join(",")})
    ORDER BY b.store_id,b.account_type,b.account_name,b.account_id`).bind(...stores)
    .all<{account_id:string;store_id:string;account_type:string;account_name:string;status:string;balance_mga:number;opening_balance_status:string;opening_balance_mga:number;opening_balance_reason:string;version:number}>();
  return json({ protocolVersion: 1, accounts: result.results ?? [], storeIds: stores });
}


/** Create one canonical expense and its single linked OUTFLOW atomically. */
export async function createFinancialExpense(request: Request, env: SyncEnv): Promise<Response> {
  const session = await getSession(request, env);
  if (isResponse(session)) return session;
  if (session.role === "VENDEUR") return json({ error: "PERMISSION_DENIED" }, 403);
  let input: unknown;
  try { input = await request.json(); } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  const allowed = ["storeId","idempotencyKey","accountId","category","amountMga","paymentMethod","description","occurredAt"];
  const categories = ["LOYER","ELECTRICITE","EAU","INTERNET_TELEPHONE","TRANSPORT","CARBURANT",
    "SALAIRE","ENTRETIEN_REPARATION","FOURNITURES","FRAIS_BANCAIRES","AUTRES"];
  const methods = ["CASH","MVOLA","ORANGE_MONEY","AIRTEL_MONEY","CHEQUE","VIREMENT","BANK","OTHER"];
  if (!object(input) || Object.keys(input).some(k => !allowed.includes(k)) ||
      typeof input.storeId !== "string" || !STORE_IDS.has(input.storeId) ||
      typeof input.idempotencyKey !== "string" || !UUID.test(input.idempotencyKey) ||
      typeof input.accountId !== "string" || !UUID.test(input.accountId) ||
      typeof input.category !== "string" || !categories.includes(input.category) ||
      !isMGA(input.amountMga, false) || typeof input.paymentMethod !== "string" || !methods.includes(input.paymentMethod) ||
      (input.description !== undefined && (typeof input.description !== "string" || input.description.length > 500)) ||
      (input.occurredAt !== undefined && (!Number.isSafeInteger(input.occurredAt) || Number(input.occurredAt) < 0))) {
    return json({ error: "FINANCIAL_EXPENSE_PAYLOAD_INVALID" }, 400);
  }
  const storeId = input.storeId;
  if (!session.storeIds.includes(storeId)) return json({ error: "STORE_ACCESS_DENIED" }, 403);
  const key = input.idempotencyKey;
  const accountId = input.accountId;
  const amount = input.amountMga;
  const method = input.paymentMethod;
  const description = (input.description as string | undefined)?.trim() ?? "";
  const occurredAt = (input.occurredAt as number | undefined) ?? Math.floor(Date.now() / 1000);
  const categoryFor = (m: string): string => ["CHEQUE","VIREMENT","BANK"].includes(m) ? "BANK" : m;
  const paymentCategory = categoryFor(method);
  const prior = await env.DB.prepare(`SELECT expense_id,store_id,account_id,category,amount_mga,payment_method,payment_category,description,occurred_at
    FROM financial_expenses WHERE idempotency_key=?1`).bind(key)
    .first<{expense_id:string;store_id:string;account_id:string;category:string;amount_mga:number;payment_method:string;payment_category:string;description:string;occurred_at:number}>();
  if (prior) {
    if (prior.store_id === storeId && prior.account_id === accountId && prior.category === input.category &&
        prior.amount_mga === amount && prior.payment_method === method && prior.payment_category === paymentCategory &&
        prior.description === description && prior.occurred_at === occurredAt)
      return json({ status: "APPLIED", expenseId: prior.expense_id, replayed: true });
    return json({ error: "IDEMPOTENCY_KEY_REUSED" }, 409);
  }
  const account = await env.DB.prepare(`SELECT account_type,status FROM financial_accounts
    WHERE account_id=?1 AND store_id=?2`).bind(accountId,storeId)
    .first<{account_type:string;status:string}>();
  if (!account) return json({ error: "FINANCIAL_ACCOUNT_NOT_FOUND" }, 404);
  if (account.status !== "ACTIVE") return json({ error: "FINANCIAL_ACCOUNT_INACTIVE" }, 409);
  if (account.account_type !== paymentCategory) return json({ error: "PAYMENT_METHOD_ACCOUNT_MISMATCH" }, 409);
  const expenseId = key;
  const now = Math.floor(Date.now() / 1000);
  const transactionId = id("ft_");
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO financial_expenses
        (expense_id,store_id,account_id,category,amount_mga,payment_method,payment_category,description,idempotency_key,occurred_at,created_by,created_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)`)
        .bind(expenseId,storeId,accountId,input.category,amount,method,paymentCategory,description,key,occurredAt,session.principalId,now),
      env.DB.prepare(`INSERT INTO financial_transactions
        (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,payment_category,
         source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
        VALUES(?1,?2,?3,'EXPENSE','OUTFLOW',?4,?5,?6,'EXPENSE',?7,?8,?9,'CONFIRMED',?10,?11,?12)`)
        .bind(transactionId,storeId,accountId,amount,method,paymentCategory,expenseId,key,description,occurredAt,session.principalId,now)
    ]);
  } catch (error) {
    console.error("FINANCIAL_EXPENSE_D1_BATCH_FAILED", error instanceof Error ? error.message : String(error));
    const raced = await env.DB.prepare(`SELECT expense_id,store_id,account_id,category,amount_mga,payment_method,payment_category,description,occurred_at
      FROM financial_expenses WHERE idempotency_key=?1`).bind(key)
      .first<{expense_id:string;store_id:string;account_id:string;category:string;amount_mga:number;payment_method:string;payment_category:string;description:string;occurred_at:number}>();
    if (raced && raced.store_id === storeId && raced.account_id === accountId && raced.category === input.category &&
        raced.amount_mga === amount && raced.payment_method === method && raced.description === description && raced.occurred_at === occurredAt)
      return json({ status: "APPLIED", expenseId: raced.expense_id, replayed: true });
    return json({ error: "FINANCIAL_EXPENSE_CONFLICT" }, 409);
  }
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM financial_transactions
    WHERE source_type='EXPENSE' AND source_id=?1 AND transaction_type='EXPENSE' AND direction='OUTFLOW' AND status='CONFIRMED'`)
    .bind(expenseId).first<{count:number}>();
  if (count?.count !== 1) return json({ error: "EXPENSE_LEDGER_READBACK_FAILED" }, 500);
  return json({ status: "APPLIED", expenseId, transactionId }, 201);
}


/** Create a shared supplier master record; purchases remain store-scoped. */
export async function createSupplier(request: Request, env: SyncEnv): Promise<Response> {
  const session = await getSession(request, env);
  if (isResponse(session)) return session;
  if (session.role === "VENDEUR") return json({ error: "PERMISSION_DENIED" }, 403);
  let input: unknown;
  try { input = await request.json(); } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  const allowed = ["displayName","phone","address","notes","idempotencyKey"];
  if (!object(input) || Object.keys(input).some(k => !allowed.includes(k)) ||
      !text(input.displayName,160) ||
      typeof input.idempotencyKey !== "string" || !UUID.test(input.idempotencyKey) ||
      (input.phone !== undefined && (typeof input.phone !== "string" || input.phone.length > 40)) ||
      (input.address !== undefined && (typeof input.address !== "string" || input.address.length > 300)) ||
      (input.notes !== undefined && (typeof input.notes !== "string" || input.notes.length > 1000)))
    return json({ error: "SUPPLIER_PAYLOAD_INVALID" }, 400);

  const key = input.idempotencyKey;
  const displayName = input.displayName.trim();
  const phone = (input.phone as string|undefined)?.trim() ?? "";
  const address = (input.address as string|undefined)?.trim() ?? "";
  const notes = (input.notes as string|undefined)?.trim() ?? "";
  const existing = await env.DB.prepare(`SELECT supplier_id,display_name,phone,address,notes,status
    FROM business_suppliers WHERE idempotency_key=?1`).bind(key)
    .first<{supplier_id:string;display_name:string;phone:string;address:string;notes:string;status:string}>();
  if (existing) {
    const same = existing.display_name===displayName && existing.phone===phone &&
      existing.address===address && existing.notes===notes && existing.status==="ACTIVE";
    return same ? json({status:"CREATED",supplierId:existing.supplier_id,displayName,replayed:true}) :
      json({error:"IDEMPOTENCY_KEY_REUSED"},409);
  }

  const supplierId = id("sup_");
  const now = Math.floor(Date.now()/1000);
  try {
    await env.DB.prepare(`INSERT INTO business_suppliers
      (supplier_id,display_name,phone,address,notes,status,version,created_by,created_at,updated_at,idempotency_key)
      VALUES(?1,?2,?3,?4,?5,'ACTIVE',1,?6,?7,?7,?8)`)
      .bind(supplierId,displayName,phone,address,notes,session.principalId,now,key).run();
  } catch (error) {
    console.error("SUPPLIER_CREATE_FAILED",error instanceof Error ? error.message : String(error));
    const raced = await env.DB.prepare(`SELECT supplier_id,display_name,phone,address,notes,status
      FROM business_suppliers WHERE idempotency_key=?1`).bind(key)
      .first<{supplier_id:string;display_name:string;phone:string;address:string;notes:string;status:string}>();
    if (!raced) return json({ error: "SUPPLIER_CREATE_CONFLICT" },409);
    const same = raced.display_name===displayName && raced.phone===phone &&
      raced.address===address && raced.notes===notes && raced.status==="ACTIVE";
    return same ? json({status:"CREATED",supplierId:raced.supplier_id,displayName,replayed:true}) :
      json({error:"IDEMPOTENCY_KEY_REUSED"},409);
  }
  const readback = await env.DB.prepare(`SELECT supplier_id FROM business_suppliers
    WHERE supplier_id=?1 AND idempotency_key=?2`).bind(supplierId,key)
    .first<{supplier_id:string}>();
  if (readback?.supplier_id !== supplierId) return json({error:"SUPPLIER_READBACK_FAILED"},500);
  return json({ status:"CREATED",supplierId,displayName },201);
}

/** Create a received purchase and its stock receipt movements as one D1 batch. */
export async function createPurchase(request: Request, env: SyncEnv): Promise<Response> {
  const session = await getSession(request, env);
  if (isResponse(session)) return session;
  if (session.role === "VENDEUR") return json({ error: "PERMISSION_DENIED" },403);
  let input: unknown;
  try { input = await request.json(); } catch { return json({ error:"REQUEST_INVALID" },400); }
  const allowed = ["storeId","supplierId","idempotencyKey","lines"];
  if (!object(input) || Object.keys(input).some(k=>!allowed.includes(k)) ||
      typeof input.storeId!=="string" || !STORE_IDS.has(input.storeId) ||
      typeof input.supplierId!=="string" || input.supplierId.length>100 ||
      typeof input.idempotencyKey!=="string" || !UUID.test(input.idempotencyKey) ||
      !Array.isArray(input.lines) || input.lines.length<1 || input.lines.length>100)
    return json({error:"PURCHASE_PAYLOAD_INVALID"},400);
  const storeId=input.storeId;
  if (!session.storeIds.includes(storeId)) return json({error:"STORE_ACCESS_DENIED"},403);
  const supplierId=input.supplierId;
  const key=input.idempotencyKey;
  const normalized: Array<{productId:string;quantity:number;unitCostMga:number;productCode:string;productName:string;lineTotalMga:number}>=[];
  const seen=new Set<string>();
  let total=0;
  for (const raw of input.lines) {
    if (!object(raw) || Object.keys(raw).some(k=>!["productId","quantity","unitCostMga"].includes(k)) ||
        typeof raw.productId!=="string" || !UUID.test(raw.productId) ||
        !Number.isSafeInteger(raw.quantity) || Number(raw.quantity)<1 || Number(raw.quantity)>2147483647 ||
        !isMGA(raw.unitCostMga,true) || seen.has(raw.productId))
      return json({error:"PURCHASE_LINE_INVALID"},400);
    seen.add(raw.productId);
    const product=await env.DB.prepare("SELECT product_code,name,is_active FROM business_products WHERE product_id=?1")
      .bind(raw.productId).first<{product_code:string;name:string;is_active:number}>();
    if(!product || product.is_active!==1) return json({error:"PURCHASE_PRODUCT_UNAVAILABLE",productId:raw.productId},409);
    const lineTotal=Number(raw.quantity)*Number(raw.unitCostMga);
    if(!Number.isSafeInteger(lineTotal) || lineTotal<0 || total>Number.MAX_SAFE_INTEGER-lineTotal)
      return json({error:"PURCHASE_TOTAL_INVALID"},400);
    total+=lineTotal;
    normalized.push({productId:raw.productId,quantity:Number(raw.quantity),unitCostMga:Number(raw.unitCostMga),
      productCode:product.product_code,productName:product.name,lineTotalMga:lineTotal});
  }
  if(total<1) return json({error:"PURCHASE_TOTAL_INVALID"},400);
  const supplier=await env.DB.prepare("SELECT status FROM business_suppliers WHERE supplier_id=?1")
    .bind(supplierId).first<{status:string}>();
  if(!supplier || supplier.status!=="ACTIVE") return json({error:"SUPPLIER_UNAVAILABLE"},409);
  const prior=await env.DB.prepare("SELECT purchase_id,store_id,supplier_id,total_mga,status FROM business_purchases WHERE idempotency_key=?1")
    .bind(key).first<{purchase_id:string;store_id:string;supplier_id:string;total_mga:number;status:string}>();
  if(prior){
    const priorLines=await env.DB.prepare(`SELECT product_id,quantity,unit_cost_mga,line_total_mga
      FROM business_purchase_lines WHERE purchase_id=?1 ORDER BY product_id`).bind(prior.purchase_id)
      .all<{product_id:string;quantity:number;unit_cost_mga:number;line_total_mga:number}>();
    const requested=[...normalized].sort((a,b)=>a.productId.localeCompare(b.productId));
    const existing=priorLines.results??[];
    const same=prior.store_id===storeId && prior.supplier_id===supplierId && prior.total_mga===total &&
      prior.status==="RECEIVED" && existing.length===requested.length &&
      existing.every((line,i)=>line.product_id===requested[i].productId && line.quantity===requested[i].quantity &&
        line.unit_cost_mga===requested[i].unitCostMga && line.line_total_mga===requested[i].lineTotalMga);
    return same ? json({status:"RECEIVED",purchaseId:prior.purchase_id,replayed:true}) :
      json({error:"IDEMPOTENCY_KEY_REUSED"},409);
  }
  const now=Math.floor(Date.now()/1000);
  const purchaseNumber="ACH-"+key.toUpperCase();
  const statements:D1PreparedStatement[]=[
    env.DB.prepare(`INSERT INTO business_purchases
      (purchase_id,purchase_number,store_id,supplier_id,total_mga,status,idempotency_key,actor_principal_id,created_at)
      VALUES(?1,?2,?3,?4,?5,'RECEIVED',?6,?7,?8)`)
      .bind(key,purchaseNumber,storeId,supplierId,total,key,session.principalId,now)
  ];
  for(const line of normalized){
    statements.push(env.DB.prepare(`INSERT INTO business_purchase_lines
      (purchase_line_id,purchase_id,product_id,product_code_snapshot,product_name_snapshot,quantity,unit_cost_mga,line_total_mga)
      VALUES(?1,?2,?3,?4,?5,?6,?7,?8)`)
      .bind(id("pl_"),key,line.productId,line.productCode,line.productName,line.quantity,line.unitCostMga,line.lineTotalMga));
    statements.push(env.DB.prepare(`INSERT INTO business_stock_movements
      (movement_id,store_id,product_id,movement_type,quantity_delta,reference_id,actor_principal_id,created_at)
      VALUES(?1,?2,?3,'RECEIPT',?4,?5,?6,?7)`)
      .bind(id("sm_"),storeId,line.productId,line.quantity,key,session.principalId,now));
    statements.push(env.DB.prepare(`INSERT INTO business_stock(store_id,product_id,quantity,version,updated_at)
      VALUES(?1,?2,?3,1,?4)
      ON CONFLICT(store_id,product_id) DO UPDATE SET quantity=quantity+excluded.quantity,
        version=version+1,updated_at=excluded.updated_at`)
      .bind(storeId,line.productId,line.quantity,now));
  }
  try { await env.DB.batch(statements); }
  catch(error){
    console.error("PURCHASE_D1_BATCH_FAILED",error instanceof Error?error.message:String(error));
    const raced=await env.DB.prepare("SELECT purchase_id,store_id,supplier_id,total_mga,status FROM business_purchases WHERE idempotency_key=?1")
      .bind(key).first<{purchase_id:string;store_id:string;supplier_id:string;total_mga:number;status:string}>();
    if(!raced)return json({error:"PURCHASE_WRITE_CONFLICT"},409);
    const racedLines=await env.DB.prepare("SELECT product_id,quantity,unit_cost_mga,line_total_mga FROM business_purchase_lines WHERE purchase_id=?1 ORDER BY product_id")
      .bind(raced.purchase_id).all<{product_id:string;quantity:number;unit_cost_mga:number;line_total_mga:number}>();
    const requested=[...normalized].sort((a,b)=>a.productId.localeCompare(b.productId));
    const existing=racedLines.results??[];
    const same=raced.store_id===storeId&&raced.supplier_id===supplierId&&raced.total_mga===total&&
      raced.status==="RECEIVED"&&existing.length===requested.length&&existing.every((line,i)=>
        line.product_id===requested[i].productId&&line.quantity===requested[i].quantity&&
        line.unit_cost_mga===requested[i].unitCostMga&&line.line_total_mga===requested[i].lineTotalMga);
    return same?json({status:"RECEIVED",purchaseId:raced.purchase_id,replayed:true}):
      json({error:"IDEMPOTENCY_KEY_REUSED"},409);
  }
  const readback=await env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM business_purchase_lines WHERE purchase_id=?1) AS line_count,
      (SELECT COUNT(*) FROM business_stock_movements WHERE reference_id=?1 AND movement_type='RECEIPT') AS receipt_count`)
    .bind(key).first<{line_count:number;receipt_count:number}>();
  if(readback?.line_count!==normalized.length || readback?.receipt_count!==normalized.length)
    return json({error:"PURCHASE_READBACK_FAILED"},500);
  return json({status:"RECEIVED",purchaseId:key,purchaseNumber,totalMga:total},201);
}

/** Record only the amount actually paid to a supplier as one financial OUTFLOW. */
export async function createSupplierPayment(request: Request, env: SyncEnv): Promise<Response> {
  const session=await getSession(request,env);
  if(isResponse(session))return session;
  if(session.role==="VENDEUR")return json({error:"PERMISSION_DENIED"},403);
  let input:unknown;
  try{input=await request.json();}catch{return json({error:"REQUEST_INVALID"},400);}
  const allowed=["storeId","purchaseId","accountId","idempotencyKey","amountMga","paymentMethod","note"];
  const methods=["CASH","MVOLA","ORANGE_MONEY","AIRTEL_MONEY","CHEQUE","VIREMENT","BANK","OTHER"];
  if(!object(input)||Object.keys(input).some(k=>!allowed.includes(k))||
    typeof input.storeId!=="string"||!STORE_IDS.has(input.storeId)||
    typeof input.purchaseId!=="string"||input.purchaseId.length>100||
    typeof input.accountId!=="string"||!UUID.test(input.accountId)||
    typeof input.idempotencyKey!=="string"||!UUID.test(input.idempotencyKey)||
    !isMGA(input.amountMga,false)||typeof input.paymentMethod!=="string"||!methods.includes(input.paymentMethod)||
    (input.note!==undefined&&(typeof input.note!=="string"||input.note.length>500)))
    return json({error:"SUPPLIER_PAYMENT_PAYLOAD_INVALID"},400);
  const storeId=input.storeId;
  if(!session.storeIds.includes(storeId))return json({error:"STORE_ACCESS_DENIED"},403);
  const purchaseId=input.purchaseId,accountId=input.accountId,key=input.idempotencyKey,amount=input.amountMga;
  const method=input.paymentMethod,note=(input.note as string|undefined)?.trim()??"";
  const paymentCategory=["CHEQUE","VIREMENT","BANK"].includes(method)?"BANK":method;
  const prior=await env.DB.prepare(`SELECT payment_id,purchase_id,store_id,account_id,amount_mga,payment_method,payment_category,note
    FROM business_supplier_payments WHERE idempotency_key=?1`).bind(key)
    .first<{payment_id:string;purchase_id:string;store_id:string;account_id:string;amount_mga:number;payment_method:string;payment_category:string;note:string}>();
  if(prior){
    const same=prior.purchase_id===purchaseId&&prior.store_id===storeId&&prior.account_id===accountId&&
      prior.amount_mga===amount&&prior.payment_method===method&&prior.payment_category===paymentCategory&&prior.note===note;
    return same?json({status:"APPLIED",paymentId:prior.payment_id,replayed:true}):json({error:"IDEMPOTENCY_KEY_REUSED"},409);
  }
  const purchase=await env.DB.prepare(`SELECT p.total_mga,p.status,
      COALESCE((SELECT SUM(sp.amount_mga) FROM business_supplier_payments sp WHERE sp.purchase_id=p.purchase_id),0) AS paid_mga
    FROM business_purchases p WHERE p.purchase_id=?1 AND p.store_id=?2`)
    .bind(purchaseId,storeId).first<{total_mga:number;status:string;paid_mga:number}>();
  if(!purchase||purchase.status!=="RECEIVED")return json({error:"PURCHASE_NOT_FOUND"},404);
  if(amount>purchase.total_mga-purchase.paid_mga)return json({error:"SUPPLIER_PAYMENT_OVERPAYMENT"},409);
  const account=await env.DB.prepare("SELECT account_type,status FROM financial_accounts WHERE account_id=?1 AND store_id=?2")
    .bind(accountId,storeId).first<{account_type:string;status:string}>();
  if(!account)return json({error:"FINANCIAL_ACCOUNT_NOT_FOUND"},404);
  if(account.status!=="ACTIVE")return json({error:"FINANCIAL_ACCOUNT_INACTIVE"},409);
  if(account.account_type!==paymentCategory)return json({error:"PAYMENT_METHOD_ACCOUNT_MISMATCH"},409);
  const now=Math.floor(Date.now()/1000),paymentId=key,transactionId=id("ft_");
  try{
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO business_supplier_payments
        (payment_id,purchase_id,store_id,amount_mga,payment_method,payment_category,account_id,idempotency_key,note,actor_principal_id,created_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`)
        .bind(paymentId,purchaseId,storeId,amount,method,paymentCategory,accountId,key,note,session.principalId,now),
      env.DB.prepare(`INSERT INTO financial_transactions
        (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,payment_category,
         source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
        VALUES(?1,?2,?3,'SUPPLIER_PAYMENT','OUTFLOW',?4,?5,?6,'SUPPLIER_PAYMENT',?7,?8,?9,'CONFIRMED',?10,?11,?10)`)
        .bind(transactionId,storeId,accountId,amount,method,paymentCategory,paymentId,key,note,now,session.principalId)
    ]);
  }catch(error){
    console.error("SUPPLIER_PAYMENT_D1_BATCH_FAILED",error instanceof Error?error.message:String(error));
    const raced=await env.DB.prepare(`SELECT payment_id,purchase_id,store_id,account_id,amount_mga,payment_method,payment_category,note
      FROM business_supplier_payments WHERE idempotency_key=?1`).bind(key)
      .first<{payment_id:string;purchase_id:string;store_id:string;account_id:string;amount_mga:number;payment_method:string;payment_category:string;note:string}>();
    if(!raced)return json({error:"SUPPLIER_PAYMENT_WRITE_CONFLICT"},409);
    const same=raced.purchase_id===purchaseId&&raced.store_id===storeId&&raced.account_id===accountId&&
      raced.amount_mga===amount&&raced.payment_method===method&&raced.payment_category===paymentCategory&&raced.note===note;
    return same?json({status:"APPLIED",paymentId:raced.payment_id,replayed:true}):
      json({error:"IDEMPOTENCY_KEY_REUSED"},409);
  }
  const count=await env.DB.prepare(`SELECT COUNT(*) AS count FROM financial_transactions
    WHERE source_type='SUPPLIER_PAYMENT' AND source_id=?1 AND transaction_type='SUPPLIER_PAYMENT'
      AND direction='OUTFLOW' AND status='CONFIRMED'`).bind(paymentId).first<{count:number}>();
  if(count?.count!==1)return json({error:"SUPPLIER_PAYMENT_READBACK_FAILED"},500);
  return json({status:"APPLIED",paymentId,transactionId},201);
}


/** Read the shared supplier directory and outstanding balances in granted stores. */
export async function readSuppliers(request: Request, env: SyncEnv): Promise<Response> {
  const session=await getSession(request,env);
  if(isResponse(session))return session;
  if(session.role==="VENDEUR")return json({error:"PERMISSION_DENIED"},403);
  let input:unknown;
  try{input=await request.json();}catch{return json({error:"REQUEST_INVALID"},400);}
  if(!object(input)||Object.keys(input).some(k=>k!=="storeIds")||
    (input.storeIds!==undefined&&(!Array.isArray(input.storeIds)||input.storeIds.length<1||
      input.storeIds.some(s=>typeof s!=="string"||!STORE_IDS.has(s)))))
    return json({error:"SUPPLIER_READ_PAYLOAD_INVALID"},400);
  const stores=(input.storeIds as string[]|undefined)??session.storeIds;
  if(!stores.length||stores.some(s=>!session.storeIds.includes(s)))return json({error:"STORE_ACCESS_DENIED"},403);
  const placeholders=stores.map(()=>"?").join(",");
  const suppliers=await env.DB.prepare(`SELECT s.supplier_id,s.display_name,s.phone,s.address,s.notes,s.status,s.version,
      (SELECT COALESCE(SUM(p.total_mga),0) FROM business_purchases p
        WHERE p.supplier_id=s.supplier_id AND p.store_id IN (${placeholders}) AND p.status='RECEIVED') AS purchased_mga,
      (SELECT COALESCE(SUM(sp.amount_mga),0) FROM business_supplier_payments sp
        JOIN business_purchases p ON p.purchase_id=sp.purchase_id
        WHERE p.supplier_id=s.supplier_id AND p.store_id IN (${placeholders})) AS paid_mga
    FROM business_suppliers s ORDER BY s.display_name,s.supplier_id`)
    .bind(...stores,...stores).all<{supplier_id:string;display_name:string;phone:string;address:string;notes:string;status:string;version:number;purchased_mga:number;paid_mga:number}>();
  const balances=await env.DB.prepare(`SELECT p.supplier_id,p.store_id,
      SUM(p.total_mga) AS purchased_mga,
      COALESCE((SELECT SUM(sp.amount_mga) FROM business_supplier_payments sp
        WHERE sp.purchase_id IN (SELECT px.purchase_id FROM business_purchases px
          WHERE px.supplier_id=p.supplier_id AND px.store_id=p.store_id)),0) AS paid_mga
    FROM business_purchases p WHERE p.store_id IN (${placeholders}) AND p.status='RECEIVED'
    GROUP BY p.supplier_id,p.store_id ORDER BY p.supplier_id,p.store_id`)
    .bind(...stores).all<{supplier_id:string;store_id:string;purchased_mga:number;paid_mga:number}>();
  return json({protocolVersion:1,storeIds:stores,suppliers:(suppliers.results??[]).map(s=>({
    ...s,outstanding_mga:s.purchased_mga-s.paid_mga
  })),balances:(balances.results??[]).map(b=>({...b,outstanding_mga:b.purchased_mga-b.paid_mga}))});
}

/** Read store-scoped purchases with their paid/debt totals and immutable line snapshots. */
export async function readPurchases(request: Request, env: SyncEnv): Promise<Response> {
  const session=await getSession(request,env);
  if(isResponse(session))return session;
  if(session.role==="VENDEUR")return json({error:"PERMISSION_DENIED"},403);
  let input:unknown;
  try{input=await request.json();}catch{return json({error:"REQUEST_INVALID"},400);}
  if(!object(input)||Object.keys(input).some(k=>!["storeId","supplierId","limit"].includes(k))||
    typeof input.storeId!=="string"||!STORE_IDS.has(input.storeId)||
    (input.supplierId!==undefined&&(typeof input.supplierId!=="string"||input.supplierId.length>100))||
    (input.limit!==undefined&&(!Number.isSafeInteger(input.limit)||Number(input.limit)<1||Number(input.limit)>100)))
    return json({error:"PURCHASE_READ_PAYLOAD_INVALID"},400);
  const storeId=input.storeId;
  if(!session.storeIds.includes(storeId))return json({error:"STORE_ACCESS_DENIED"},403);
  const limit=(input.limit as number|undefined)??50;
  const supplierFilter=input.supplierId as string|undefined;
  const result=await env.DB.prepare(`SELECT p.purchase_id,p.purchase_number,p.store_id,p.supplier_id,
      s.display_name AS supplier_name,p.total_mga,p.status,p.created_at,
      COALESCE((SELECT SUM(sp.amount_mga) FROM business_supplier_payments sp WHERE sp.purchase_id=p.purchase_id),0) AS paid_mga
    FROM business_purchases p JOIN business_suppliers s ON s.supplier_id=p.supplier_id
    WHERE p.store_id=?1 AND (?2 IS NULL OR p.supplier_id=?2)
    ORDER BY p.created_at DESC,p.purchase_id DESC LIMIT ?3`)
    .bind(storeId,supplierFilter??null,limit)
    .all<{purchase_id:string;purchase_number:string;store_id:string;supplier_id:string;supplier_name:string;total_mga:number;status:string;created_at:number;paid_mga:number}>();
  const purchases=result.results??[];
  if(!purchases.length)return json({protocolVersion:1,storeId,purchases:[]});
  const ids=purchases.map(p=>p.purchase_id);
  const lines=await env.DB.prepare(`SELECT purchase_line_id,purchase_id,product_id,product_code_snapshot,
      product_name_snapshot,quantity,unit_cost_mga,line_total_mga
    FROM business_purchase_lines WHERE purchase_id IN (${ids.map(()=>"?").join(",")})
    ORDER BY purchase_id,product_name_snapshot,purchase_line_id`)
    .bind(...ids).all<{purchase_line_id:string;purchase_id:string;product_id:string;product_code_snapshot:string;product_name_snapshot:string;quantity:number;unit_cost_mga:number;line_total_mga:number}>();
  const byPurchase=new Map<string,typeof lines.results>();
  for(const line of lines.results??[]){
    const list=byPurchase.get(line.purchase_id)??[];
    list.push(line);
    byPurchase.set(line.purchase_id,list);
  }
  return json({protocolVersion:1,storeId,purchases:purchases.map(p=>({
    ...p,outstanding_mga:p.total_mga-p.paid_mga,lines:byPurchase.get(p.purchase_id)??[]
  }))});
}


const MADAGASCAR_TZ = "Africa/Antananarivo";
function madagascarDay(nowMs = Date.now()): { date: string; start: number; end: number } {
  // Madagascar is UTC+03:00 and does not observe daylight-saving time.
  const shifted = new Date(nowMs + 3 * 60 * 60 * 1000);
  const date = shifted.toISOString().slice(0, 10);
  const start = Math.floor(Date.parse(date + "T00:00:00Z") / 1000) - 3 * 3600;
  return { date, start, end: start + 86400 };
}
function previousBusinessDate(date: string): string {
  return new Date(Date.parse(date + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);
}
interface DailySessionRow {
  session_id: string; store_id: string; account_id: string; business_date: string;
  status: string; opening_balance_mga: number; expected_balance_mga: number;
  opening_status: string; opening_counted_balance_mga: number | null; opening_difference_mga: number | null;
  opening_confirmed_by: string | null; opening_confirmed_at: number | null;
  opening_validated_by: string | null; opening_validated_at: number | null; opening_rejection_reason: string;
  counted_balance_mga: number | null; difference_mga: number | null;
  no_movement_confirmed: number; closing_reason: string; correction_reason: string;
  submitted_by: string | null; submitted_at: number | null; validated_by: string | null;
  validated_at: number | null; version: number; account_name: string; account_type: string;
}
async function dailyScope(request: Request, env: SyncEnv): Promise<SessionContext | Response> {
  const session = await getSession(request, env);
  if (isResponse(session)) return session;
  if (session.role === "VENDEUR") return json({ error: "PERMISSION_DENIED" }, 403);
  return session;
}
/** Open today's account sessions idempotently, with the ledger as balance authority. */
type DailyOpeningResult = {
  protocolVersion: 1;
  businessDate: string;
  timezone: string;
  sessions: DailySessionRow[];
  reopenRequests: Record<string, unknown>[];
  blockedAccounts: Array<{accountId:string;storeId:string;reason:string}>;
  storeIds: string[];
};

async function openDailySessionsForStores(
  env: SyncEnv,
  stores: string[],
  actorPrincipalId: string,
  actorType: "AUTHENTICATED_GERANT" | "SCHEDULED_CRON",
): Promise<DailyOpeningResult> {
  const day = madagascarDay();
  const yesterday = previousBusinessDate(day.date);
  const accounts = await env.DB.prepare(`SELECT account_id,store_id,opening_balance_status FROM financial_accounts
    WHERE status='ACTIVE' AND store_id IN (${stores.map(() => "?").join(",")})
    ORDER BY store_id,account_id`).bind(...stores)
    .all<{account_id:string;store_id:string;opening_balance_status:string}>();
  const blocked: Array<{accountId:string;storeId:string;reason:string}> = [];
  for (const account of accounts.results ?? []) {
    if (account.opening_balance_status !== "SET") {
      blocked.push({accountId:account.account_id,storeId:account.store_id,reason:"OPENING_BALANCE_NOT_SET"});
      continue;
    }
    const prior = await env.DB.prepare(`SELECT status,counted_balance_mga,opening_status FROM financial_daily_sessions
      WHERE account_id=?1 AND business_date=?2
        AND NOT EXISTS (SELECT 1 FROM financial_daily_sessions child WHERE child.reopened_from_session_id=financial_daily_sessions.session_id)
      ORDER BY created_at DESC LIMIT 1`).bind(account.account_id,yesterday)
      .first<{status:string;counted_balance_mga:number|null;opening_status:string}>();
    const anyPrior = await env.DB.prepare(`SELECT business_date FROM financial_daily_sessions
      WHERE account_id=?1 AND business_date<?2 ORDER BY business_date DESC LIMIT 1`)
      .bind(account.account_id,day.date).first<{business_date:string}>();
    if (anyPrior && (!prior || prior.status !== "APPROVED" || prior.opening_status !== "CONFIRMED" || prior.counted_balance_mga === null)) {
      blocked.push({accountId:account.account_id,storeId:account.store_id,reason:"PREVIOUS_DAY_NOT_APPROVED"});
      continue;
    }
    const balance = await env.DB.prepare(`SELECT balance_mga FROM financial_account_balances
      WHERE account_id=?1 AND store_id=?2`).bind(account.account_id,account.store_id)
      .first<{balance_mga:number}>();
    if (!balance) continue;
    const movement = await env.DB.prepare(`SELECT COALESCE(SUM(CASE
      WHEN direction='INFLOW' THEN amount_mga ELSE -amount_mga END),0) AS net_mga
      FROM financial_transactions WHERE account_id=?1 AND store_id=?2 AND status='CONFIRMED'
      AND source_type<>'OPENING_BALANCE' AND occurred_at>=?3 AND occurred_at<?4`)
      .bind(account.account_id,account.store_id,day.start,day.end).first<{net_mga:number}>();
    const net = Number(movement?.net_mga ?? 0);
    const opening = prior ? Number(prior.counted_balance_mga) : Number(balance.balance_mga) - net;
    const expected = opening + net;
    if (!Number.isSafeInteger(opening) || !Number.isSafeInteger(expected) ||
        expected !== Number(balance.balance_mga)) {
      blocked.push({accountId:account.account_id,storeId:account.store_id,reason:"BALANCE_RECONCILIATION_REQUIRED"});
      continue;
    }
    const sessionId = crypto.randomUUID();
    const openedAt=Math.floor(Date.now()/1000);
    const inserted = await env.DB.prepare(`INSERT OR IGNORE INTO financial_daily_sessions
      (session_id,store_id,account_id,business_date,timezone,status,opening_balance_mga,
       expected_balance_mga,created_at,updated_at,version)
      VALUES(?1,?2,?3,?4,'Africa/Antananarivo','OPEN',?5,?6,?7,?7,1)`)
      .bind(sessionId,account.store_id,account.account_id,day.date,opening,expected,openedAt).run();
    if ((inserted.meta.changes ?? 0) === 1) {
      await env.DB.prepare(`INSERT INTO financial_daily_session_events
        (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
        VALUES(?1,?2,'OPENED',?3,?4,?5)`)
        .bind(crypto.randomUUID(),sessionId,actorPrincipalId,openedAt,
          JSON.stringify({businessDate:day.date,openingBalanceMga:opening,expectedBalanceMga:expected,
            actorType})).run();
    }
  }
  const rows = await env.DB.prepare(`SELECT d.*,a.account_name,a.account_type
    FROM financial_daily_sessions d JOIN financial_accounts a
      ON a.account_id=d.account_id AND a.store_id=d.store_id
    WHERE d.business_date=?1 AND d.store_id IN (${stores.map(() => "?").join(",")})
      AND NOT EXISTS (SELECT 1 FROM financial_daily_sessions child WHERE child.reopened_from_session_id=d.session_id)
    ORDER BY d.store_id,a.account_name,d.account_id`).bind(day.date,...stores).all<DailySessionRow>();
  const reopenRequests = await env.DB.prepare(`SELECT r.request_id,r.original_session_id,r.requested_by,
      r.reason,r.created_at,d.store_id,d.account_id,d.business_date
    FROM financial_daily_reopen_requests r
    JOIN financial_daily_sessions d ON d.session_id=r.original_session_id
    WHERE r.status='PENDING' AND d.store_id IN (${stores.map(() => "?").join(",")})
    ORDER BY r.created_at,r.request_id`).bind(...stores).all<Record<string,unknown>>();
  return {protocolVersion:1,businessDate:day.date,timezone:MADAGASCAR_TZ,
    sessions:rows.results??[],reopenRequests:reopenRequests.results??[],blockedAccounts:blocked,storeIds:stores};
}

export async function openDailyFinancialSessions(request: Request, env: SyncEnv): Promise<Response> {
  const session = await dailyScope(request, env);
  if (isResponse(session)) return session;
  let input: unknown;
  try { input = await request.json(); } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  if (!object(input) || Object.keys(input).some(k => k !== "storeId") ||
      (input.storeId !== undefined && (typeof input.storeId !== "string" || !STORE_IDS.has(input.storeId))))
    return json({ error: "FINANCIAL_DAILY_QUERY_INVALID" }, 400);
  const stores = input.storeId === undefined ? session.storeIds :
    session.storeIds.includes(input.storeId as string) ? [input.storeId as string] : [];
  if (!stores.length) return json({ error: "STORE_ACCESS_DENIED" }, 403);
  const result=await openDailySessionsForStores(env,stores,session.principalId,"AUTHENTICATED_GERANT");
  return json(result);
}

/** Called only by the Cloudflare Cron Trigger at 00:00 Madagascar time (21:00 UTC). */
export async function openScheduledDailyFinancialSessions(env: SyncEnv): Promise<DailyOpeningResult> {
  const systemActor=await env.DB.prepare(`SELECT principal_id FROM auth_principals
    WHERE role='ADMIN' AND status='ACTIVE' ORDER BY created_at,principal_id LIMIT 1`)
    .first<{principal_id:string}>();
  if(!systemActor) throw new Error("DAILY_OPENING_ADMIN_ACTOR_NOT_AVAILABLE");
  return openDailySessionsForStores(env,[...STORE_IDS],systemActor.principal_id,"SCHEDULED_CRON");
}

/** GERANT submits counted cash; expected and difference are recalculated by D1 Worker. */
export async function submitDailyFinancialClosing(request: Request, env: SyncEnv): Promise<Response> {
  const session = await dailyScope(request, env);
  if (isResponse(session)) return session;
  if (session.role !== "GERANT") return json({error:"GERANT_REQUIRED"},403);
  let input: unknown;
  try { input = await request.json(); } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  if (!object(input) || Object.keys(input).some(k => !["sessionId","countedBalanceMga","noMovementConfirmed","closingReason","expectedVersion"].includes(k)) ||
      typeof input.sessionId !== "string" || !UUID.test(input.sessionId) ||
      !isMGA(input.countedBalanceMga) || typeof input.noMovementConfirmed !== "boolean" ||
      (input.closingReason !== undefined && (typeof input.closingReason !== "string" || input.closingReason.length > 500)) ||
      !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion)<1)
    return json({error:"FINANCIAL_DAILY_SUBMISSION_INVALID"},400);
  const row = await env.DB.prepare(`SELECT store_id,account_id,business_date,status,opening_status,expected_balance_mga,version
    FROM financial_daily_sessions WHERE session_id=?1`).bind(input.sessionId)
    .first<{store_id:string;account_id:string;business_date:string;status:string;opening_status:string;expected_balance_mga:number;version:number}>();
  if (!row) return json({error:"FINANCIAL_DAILY_SESSION_NOT_FOUND"},404);
  if (!session.storeIds.includes(row.store_id)) return json({error:"STORE_ACCESS_DENIED"},403);
  if (row.status !== "OPEN") return json({error:"FINANCIAL_DAILY_SESSION_NOT_OPEN"},409);
  if (row.opening_status !== "CONFIRMED") return json({error:"FINANCIAL_DAILY_OPENING_NOT_CONFIRMED"},409);
  if (row.version !== input.expectedVersion) return json({error:"VERSION_CONFLICT"},409);
  const day = madagascarDay();
  if (row.business_date !== day.date) return json({error:"FINANCIAL_DAILY_DATE_MISMATCH"},409);
  const balance = await env.DB.prepare(`SELECT balance_mga FROM financial_account_balances WHERE account_id=?1 AND store_id=?2`)
    .bind(row.account_id,row.store_id).first<{balance_mga:number}>();
  if (!balance) return json({error:"FINANCIAL_ACCOUNT_NOT_FOUND"},404);
  const expected = Number(balance.balance_mga);
  const difference = Number(input.countedBalanceMga) - expected;
  if (!Number.isSafeInteger(difference)) return json({error:"FINANCIAL_DAILY_AMOUNT_INVALID"},400);
  const movementCount = await env.DB.prepare(`SELECT COUNT(*) AS total FROM financial_transactions
    WHERE account_id=?1 AND store_id=?2 AND status='CONFIRMED' AND transaction_type<>'OPENING_BALANCE'
      AND occurred_at>=?3 AND occurred_at<?4`)
    .bind(row.account_id,row.store_id,day.start,day.end).first<{total:number}>();
  const noMove = input.noMovementConfirmed === true;
  const actualNoMovement = Number(movementCount?.total ?? 0) === 0;
  if (noMove !== actualNoMovement || (noMove && (difference !== 0 || input.closingReason !== "AUCUN_MOUVEMENT")))
    return json({error:"AUCUN_MOUVEMENT_CONFIRMATION_INVALID",movementCount:Number(movementCount?.total ?? 0)},400);
  if (!noMove && input.closingReason === "AUCUN_MOUVEMENT")
    return json({error:"AUCUN_MOUVEMENT_CONFIRMATION_INVALID"},400);
  const now = Math.floor(Date.now()/1000);
  const eventId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`UPDATE financial_daily_sessions SET expected_balance_mga=?1,counted_balance_mga=?2,
      difference_mga=?3,no_movement_confirmed=?4,closing_reason=?5,status='CLOSING_SUBMITTED',
      submitted_by=?6,submitted_at=?7,updated_at=?7,version=version+1
      WHERE session_id=?8 AND status='OPEN' AND version=?9`)
      .bind(expected,input.countedBalanceMga,difference,noMove?1:0,
        typeof input.closingReason==="string"?input.closingReason.trim():"",session.principalId,now,input.sessionId,input.expectedVersion),
    env.DB.prepare(`INSERT INTO financial_daily_session_events
      (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
      SELECT ?1,session_id,'CLOSING_SUBMITTED',?2,?3,?4 FROM financial_daily_sessions
      WHERE session_id=?5 AND status='CLOSING_SUBMITTED' AND version=?6`)
      .bind(eventId,session.principalId,now,JSON.stringify({countedBalanceMga:input.countedBalanceMga,
        expectedBalanceMga:expected,differenceMga:difference}),input.sessionId,Number(input.expectedVersion)+1),
    env.DB.prepare(`INSERT INTO financial_daily_session_events
      (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
      SELECT ?1,session_id,'CASH_ADJUSTMENT_REQUIRED',?2,?3,?4
      FROM financial_daily_sessions WHERE session_id=?5 AND status='CLOSING_SUBMITTED'
        AND version=?6 AND difference_mga<>0`)
      .bind(crypto.randomUUID(),session.principalId,now,JSON.stringify({differenceMga:difference}),
        input.sessionId,Number(input.expectedVersion)+1)
  ]);
  const saved=await env.DB.prepare(`SELECT status,version,difference_mga FROM financial_daily_sessions WHERE session_id=?1`)
    .bind(input.sessionId).first<{status:string;version:number;difference_mga:number}>();
  if (!saved || saved.status!=="CLOSING_SUBMITTED" || saved.version!==Number(input.expectedVersion)+1)
    return json({error:"VERSION_CONFLICT"},409);
  return json({status:"CLOSING_SUBMITTED",sessionId:input.sessionId,expectedBalanceMga:expected,
    countedBalanceMga:input.countedBalanceMga,differenceMga:saved.difference_mga,version:saved.version});
}

/** ADMIN decision; non-zero differences remain blocked until a CASH_ADJUSTMENT is posted. */
export async function decideDailyFinancialClosing(request: Request, env: SyncEnv): Promise<Response> {
  const session = await dailyScope(request, env);
  if (isResponse(session)) return session;
  if (session.role !== "ADMIN") return json({error:"ADMIN_REQUIRED"},403);
  let input: unknown;
  try { input = await request.json(); } catch { return json({error:"REQUEST_INVALID"},400); }
  if (!object(input) || Object.keys(input).some(k=>!["sessionId","decision","reason","expectedVersion"].includes(k)) ||
      typeof input.sessionId!=="string" || !UUID.test(input.sessionId) ||
      !["APPROVE","REJECT"].includes(String(input.decision)) ||
      (input.reason!==undefined && (typeof input.reason!=="string" || input.reason.length>500)) ||
      !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion)<2)
    return json({error:"FINANCIAL_DAILY_DECISION_INVALID"},400);
  const row=await env.DB.prepare(`SELECT store_id,status,difference_mga,version FROM financial_daily_sessions WHERE session_id=?1`)
    .bind(input.sessionId).first<{store_id:string;status:string;difference_mga:number|null;version:number}>();
  if (!row) return json({error:"FINANCIAL_DAILY_SESSION_NOT_FOUND"},404);
  if (!session.storeIds.includes(row.store_id)) return json({error:"STORE_ACCESS_DENIED"},403);
  if (row.status!=="CLOSING_SUBMITTED" || row.version!==input.expectedVersion)
    return json({error:"VERSION_CONFLICT"},409);
  if (input.decision==="APPROVE" && Number(row.difference_mga)!==0)
    return json({error:"CASH_ADJUSTMENT_REQUIRED",differenceMga:row.difference_mga},409);
  if (input.decision==="REJECT" && (typeof input.reason!=="string" || !input.reason.trim()))
    return json({error:"REJECTION_REASON_REQUIRED"},400);
  const now=Math.floor(Date.now()/1000),approved=input.decision==="APPROVE";
  const status=approved?"APPROVED":"REJECTED";
  const event=approved?"ADMIN_APPROVED":"ADMIN_REJECTED";
  const meta=JSON.stringify({reason:typeof input.reason==="string"?input.reason.trim():""});
  await env.DB.batch([
    env.DB.prepare(`UPDATE financial_daily_sessions SET status='PENDING_ADMIN_VALIDATION',updated_at=?1,
      version=version+1 WHERE session_id=?2 AND status='CLOSING_SUBMITTED' AND version=?3`)
      .bind(now,input.sessionId,input.expectedVersion),
    env.DB.prepare(`UPDATE financial_daily_sessions SET status=?1,validated_by=?2,validated_at=?3,
      correction_reason=CASE WHEN ?1='REJECTED' THEN ?4 ELSE correction_reason END,
      updated_at=?3,version=version+1 WHERE session_id=?5 AND status='PENDING_ADMIN_VALIDATION' AND version=?6`)
      .bind(status,session.principalId,now,typeof input.reason==="string"?input.reason.trim():"",input.sessionId,Number(input.expectedVersion)+1),
    env.DB.prepare(`INSERT INTO financial_daily_session_events
      (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
      SELECT ?1,session_id,?2,?3,?4,?5 FROM financial_daily_sessions
      WHERE session_id=?6 AND status=?7 AND version=?8`)
      .bind(crypto.randomUUID(),event,session.principalId,now,meta,input.sessionId,status,Number(input.expectedVersion)+2)
  ]);
  const saved=await env.DB.prepare("SELECT status,version FROM financial_daily_sessions WHERE session_id=?1")
    .bind(input.sessionId).first<{status:string;version:number}>();
  if (!saved || saved.status!==status || saved.version!==Number(input.expectedVersion)+2)
    return json({error:"VERSION_CONFLICT"},409);
  return json({status,sessionId:input.sessionId,version:saved.version});
}


/** GERANT/ADMIN requests exceptional reopening; the rejected dossier is never modified. */
export async function requestDailyFinancialReopen(request: Request, env: SyncEnv): Promise<Response> {
  const session=await dailyScope(request,env);
  if(isResponse(session)) return session;
  if(session.role!=="GERANT") return json({error:"GERANT_REQUIRED"},403);
  let input:unknown;
  try { input=await request.json(); } catch { return json({error:"REQUEST_INVALID"},400); }
  if(!object(input) || Object.keys(input).some(k=>!["requestId","sessionId","reason"].includes(k)) ||
     typeof input.requestId!=="string" || !UUID.test(input.requestId) ||
     typeof input.sessionId!=="string" || !UUID.test(input.sessionId) ||
     typeof input.reason!=="string" || !input.reason.trim() || input.reason.length>500)
    return json({error:"FINANCIAL_DAILY_REOPEN_REQUEST_INVALID"},400);
  const original=await env.DB.prepare(`SELECT store_id,status,opening_status FROM financial_daily_sessions WHERE session_id=?1`)
    .bind(input.sessionId).first<{store_id:string;status:string;opening_status:string}>();
  if(!original) return json({error:"FINANCIAL_DAILY_SESSION_NOT_FOUND"},404);
  if(!session.storeIds.includes(original.store_id)) return json({error:"STORE_ACCESS_DENIED"},403);
  if(original.status!=="REJECTED") return json({error:"FINANCIAL_DAILY_SESSION_NOT_REJECTED"},409);
  if(original.opening_status!=="CONFIRMED") return json({error:"FINANCIAL_DAILY_OPENING_NOT_CONFIRMED"},409);
  const now=Math.floor(Date.now()/1000);
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO financial_daily_reopen_requests
        (request_id,original_session_id,requested_by,reason,status,created_at)
        VALUES(?1,?2,?3,?4,'PENDING',?5)`)
        .bind(input.requestId,input.sessionId,session.principalId,input.reason.trim(),now),
      env.DB.prepare(`INSERT INTO financial_daily_session_events
        (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
        SELECT ?1,original_session_id,'REOPEN_REQUESTED',?2,?3,?4
        FROM financial_daily_reopen_requests WHERE request_id=?5 AND status='PENDING'`)
        .bind(crypto.randomUUID(),session.principalId,now,JSON.stringify({requestId:input.requestId,reason:input.reason.trim()}),input.requestId)
    ]);
  } catch {
    const existing=await env.DB.prepare(`SELECT status,requested_by,reason,new_session_id FROM financial_daily_reopen_requests WHERE request_id=?1`)
      .bind(input.requestId).first<{status:string;requested_by:string;reason:string;new_session_id:string|null}>();
    if(!existing || existing.requested_by!==session.principalId || existing.reason!==input.reason.trim())
      return json({error:"FINANCIAL_DAILY_REOPEN_REQUEST_CONFLICT"},409);
    return json({status:existing.status,requestId:input.requestId,sessionId:input.sessionId,
      newSessionId:existing.new_session_id??undefined});
  }
  return json({status:"PENDING",requestId:input.requestId,sessionId:input.sessionId},201);
}

/** ADMIN approves by creating a new linked OPEN session, or rejects the request. */
export async function decideDailyFinancialReopen(request: Request, env: SyncEnv): Promise<Response> {
  const session=await dailyScope(request,env);
  if(isResponse(session)) return session;
  if(session.role!=="ADMIN") return json({error:"ADMIN_REQUIRED"},403);
  let input:unknown;
  try { input=await request.json(); } catch { return json({error:"REQUEST_INVALID"},400); }
  if(!object(input) || Object.keys(input).some(k=>!["requestId","decision","reason"].includes(k)) ||
     typeof input.requestId!=="string" || !UUID.test(input.requestId) ||
     !["APPROVE","REJECT"].includes(String(input.decision)) ||
     (input.reason!==undefined && (typeof input.reason!=="string" || input.reason.length>500)) ||
     (input.decision==="REJECT" && (typeof input.reason!=="string" || !input.reason.trim())))
    return json({error:"FINANCIAL_DAILY_REOPEN_DECISION_INVALID"},400);
  const pending=await env.DB.prepare(`SELECT r.original_session_id,r.reason,d.store_id,d.account_id,
      d.business_date,d.opening_balance_mga,d.status AS original_status
    FROM financial_daily_reopen_requests r
    JOIN financial_daily_sessions d ON d.session_id=r.original_session_id
    WHERE r.request_id=?1 AND r.status='PENDING'`)
    .bind(input.requestId).first<{original_session_id:string;reason:string;store_id:string;account_id:string;
      business_date:string;opening_balance_mga:number;original_status:string}>();
  if(!pending) return json({error:"FINANCIAL_DAILY_REOPEN_REQUEST_NOT_PENDING"},409);
  if(!session.storeIds.includes(pending.store_id)) return json({error:"STORE_ACCESS_DENIED"},403);
  if(pending.original_status!=="REJECTED") return json({error:"FINANCIAL_DAILY_SESSION_NOT_REJECTED"},409);
  const now=Math.floor(Date.now()/1000);
  if(input.decision==="REJECT") {
    await env.DB.batch([
      env.DB.prepare(`UPDATE financial_daily_reopen_requests
        SET status='REJECTED',decided_by=?1,decided_at=?2
        WHERE request_id=?3 AND status='PENDING'`).bind(session.principalId,now,input.requestId),
      env.DB.prepare(`INSERT INTO financial_daily_session_events
        (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
        SELECT ?1,original_session_id,'REOPEN_REJECTED',?2,?3,?4
        FROM financial_daily_reopen_requests WHERE request_id=?5 AND status='REJECTED' AND decided_by=?2`)
        .bind(crypto.randomUUID(),session.principalId,now,JSON.stringify({requestId:input.requestId,reason:input.reason}),input.requestId)
    ]);
    const saved=await env.DB.prepare("SELECT status FROM financial_daily_reopen_requests WHERE request_id=?1")
      .bind(input.requestId).first<{status:string}>();
    return saved?.status==="REJECTED" ? json({status:"REJECTED",requestId:input.requestId}) :
      json({error:"FINANCIAL_DAILY_REOPEN_DECISION_CONFLICT"},409);
  }
  const balance=await env.DB.prepare(`SELECT balance_mga FROM financial_account_balances WHERE account_id=?1 AND store_id=?2`)
    .bind(pending.account_id,pending.store_id).first<{balance_mga:number}>();
  if(!balance || !Number.isSafeInteger(Number(balance.balance_mga)))
    return json({error:"FINANCIAL_ACCOUNT_BALANCE_INVALID"},409);
  const newSessionId=crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO financial_daily_sessions
      (session_id,store_id,account_id,business_date,timezone,status,opening_balance_mga,
       expected_balance_mga,correction_reason,reopened_from_session_id,opening_status,
       opening_counted_balance_mga,opening_difference_mga,opening_confirmed_by,opening_confirmed_at,
       created_at,updated_at,version)
      SELECT ?1,store_id,account_id,business_date,'Africa/Antananarivo','OPEN',
       opening_balance_mga,?2,?3,session_id,'CONFIRMED',opening_counted_balance_mga,0,
       opening_confirmed_by,opening_confirmed_at,?4,?4,1
      FROM financial_daily_sessions WHERE session_id=?5 AND status='REJECTED' AND opening_status='CONFIRMED'`)
      .bind(newSessionId,balance.balance_mga,pending.reason,now,pending.original_session_id),
    env.DB.prepare(`UPDATE financial_daily_reopen_requests
      SET status='APPROVED',decided_by=?1,decided_at=?2,new_session_id=?3
      WHERE request_id=?4 AND status='PENDING'`)
      .bind(session.principalId,now,newSessionId,input.requestId),
    env.DB.prepare(`INSERT INTO financial_daily_session_events
      (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
      SELECT ?1,original_session_id,'REOPEN_APPROVED',?2,?3,?4
      FROM financial_daily_reopen_requests WHERE request_id=?5 AND status='APPROVED' AND new_session_id=?6`)
      .bind(crypto.randomUUID(),session.principalId,now,JSON.stringify({requestId:input.requestId,newSessionId}),input.requestId,newSessionId)
  ]);
  const saved=await env.DB.prepare("SELECT status,new_session_id FROM financial_daily_reopen_requests WHERE request_id=?1")
    .bind(input.requestId).first<{status:string;new_session_id:string|null}>();
  if(!saved || saved.status!=="APPROVED" || saved.new_session_id!==newSessionId)
    return json({error:"FINANCIAL_DAILY_REOPEN_DECISION_CONFLICT"},409);
  return json({status:"APPROVED",requestId:input.requestId,newSessionId});
}


/** ADMIN-only signed cash adjustment that reconciles a non-zero daily closing difference. */
export async function recordDailyCashAdjustment(request: Request, env: SyncEnv): Promise<Response> {
  const session=await dailyScope(request,env);
  if(isResponse(session)) return session;
  if(session.role!=="ADMIN") return json({error:"ADMIN_REQUIRED"},403);
  let input:unknown;
  try { input=await request.json(); } catch { return json({error:"REQUEST_INVALID"},400); }
  if(!object(input) || Object.keys(input).some(k=>!["sessionId","idempotencyKey","reason","expectedVersion"].includes(k)) ||
     typeof input.sessionId!=="string" || !UUID.test(input.sessionId) ||
     typeof input.idempotencyKey!=="string" || !UUID.test(input.idempotencyKey) ||
     typeof input.reason!=="string" || !input.reason.trim() || input.reason.length>500 ||
     !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion)<2)
    return json({error:"FINANCIAL_CASH_ADJUSTMENT_INVALID"},400);

  const replay=await env.DB.prepare(`SELECT adjustment_id,session_id,adjustment_phase,amount_mga,direction,reason
    FROM financial_cash_adjustments WHERE idempotency_key=?1`)
    .bind(input.idempotencyKey).first<{adjustment_id:string;session_id:string;adjustment_phase:string;amount_mga:number;direction:string;reason:string}>();
  if(replay) {
    if(replay.session_id!==input.sessionId || replay.adjustment_phase!=="CLOSING" || replay.reason!==input.reason.trim())
      return json({error:"IDEMPOTENCY_KEY_REUSED"},409);
    return json({status:"APPLIED",adjustmentId:replay.adjustment_id,replayed:true,
      amountMga:replay.amount_mga,direction:replay.direction});
  }

  const row=await env.DB.prepare(`SELECT d.store_id,d.account_id,d.status,d.difference_mga,
      d.counted_balance_mga,d.version,a.account_type,a.status AS account_status
    FROM financial_daily_sessions d JOIN financial_accounts a
      ON a.account_id=d.account_id AND a.store_id=d.store_id
    WHERE d.session_id=?1`)
    .bind(input.sessionId).first<{store_id:string;account_id:string;status:string;difference_mga:number|null;
      counted_balance_mga:number|null;version:number;account_type:string;account_status:string}>();
  if(!row) return json({error:"FINANCIAL_DAILY_SESSION_NOT_FOUND"},404);
  if(!session.storeIds.includes(row.store_id)) return json({error:"STORE_ACCESS_DENIED"},403);
  if(row.status!=="CLOSING_SUBMITTED" || row.version!==input.expectedVersion)
    return json({error:"VERSION_CONFLICT"},409);
  if(row.account_status!=="ACTIVE") return json({error:"FINANCIAL_ACCOUNT_NOT_ACTIVE"},409);
  const difference=Number(row.difference_mga);
  if(!Number.isSafeInteger(difference) || difference===0 || row.counted_balance_mga===null)
    return json({error:"CASH_ADJUSTMENT_NOT_REQUIRED"},409);
  const amount=Math.abs(difference);
  if(!Number.isSafeInteger(amount) || amount<1) return json({error:"CASH_ADJUSTMENT_AMOUNT_INVALID"},400);
  const direction=difference>0?"INFLOW":"OUTFLOW";
  const adjustmentId=crypto.randomUUID(),transactionId=crypto.randomUUID();
  const now=Math.floor(Date.now()/1000);
  const method=row.account_type;
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO financial_cash_adjustments
        (adjustment_id,session_id,adjustment_phase,store_id,account_id,difference_mga,amount_mga,direction,
         reason,expected_session_version,idempotency_key,created_by,created_at)
        VALUES(?1,?2,'CLOSING',?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)`)
        .bind(adjustmentId,input.sessionId,row.store_id,row.account_id,difference,amount,direction,
          input.reason.trim(),input.expectedVersion,input.idempotencyKey,session.principalId,now),
      env.DB.prepare(`INSERT INTO financial_transactions
        (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
         payment_method,payment_category,source_type,source_id,idempotency_key,description,
         status,occurred_at,created_by,created_at)
        VALUES(?1,?2,?3,'CASH_ADJUSTMENT',?4,?5,?6,?6,'CASH_ADJUSTMENT',?7,?8,?9,
         'CONFIRMED',?10,?11,?10)`)
        .bind(transactionId,row.store_id,row.account_id,direction,amount,method,adjustmentId,
          input.idempotencyKey,input.reason.trim(),now,session.principalId),
      env.DB.prepare(`UPDATE financial_daily_sessions SET expected_balance_mga=counted_balance_mga,
        difference_mga=0,updated_at=?1,version=version+1
        WHERE session_id=?2 AND status='CLOSING_SUBMITTED' AND version=?3 AND difference_mga=?4`)
        .bind(now,input.sessionId,input.expectedVersion,difference),
      env.DB.prepare(`INSERT INTO financial_daily_session_events
        (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
        SELECT ?1,session_id,'CASH_ADJUSTMENT_APPLIED',?2,?3,?4
        FROM financial_daily_sessions WHERE session_id=?5 AND status='CLOSING_SUBMITTED'
          AND version=?6 AND difference_mga=0`)
        .bind(crypto.randomUUID(),session.principalId,now,
          JSON.stringify({adjustmentId,amountMga:amount,direction,reason:input.reason.trim()}),
          input.sessionId,Number(input.expectedVersion)+1)
    ]);
  } catch {
    const existing=await env.DB.prepare(`SELECT adjustment_id,session_id,adjustment_phase,amount_mga,direction,reason
      FROM financial_cash_adjustments WHERE idempotency_key=?1`)
      .bind(input.idempotencyKey).first<{adjustment_id:string;session_id:string;adjustment_phase:string;amount_mga:number;direction:string;reason:string}>();
    if(existing && existing.session_id===input.sessionId && existing.adjustment_phase==="CLOSING" && existing.reason===input.reason.trim())
      return json({status:"APPLIED",adjustmentId:existing.adjustment_id,replayed:true,
        amountMga:existing.amount_mga,direction:existing.direction});
    return json({error:"FINANCIAL_CASH_ADJUSTMENT_CONFLICT"},409);
  }
  const saved=await env.DB.prepare(`SELECT status,version,difference_mga FROM financial_daily_sessions WHERE session_id=?1`)
    .bind(input.sessionId).first<{status:string;version:number;difference_mga:number}>();
  if(!saved || saved.status!=="CLOSING_SUBMITTED" || saved.version!==Number(input.expectedVersion)+1 || saved.difference_mga!==0)
    return json({error:"FINANCIAL_CASH_ADJUSTMENT_READBACK_FAILED"},409);
  return json({status:"APPLIED",adjustmentId,amountMga:amount,direction,version:saved.version});
}


/** GERANT confirms the actual opening balance before any account movement is accepted. */
export async function confirmDailyFinancialOpening(request: Request, env: SyncEnv): Promise<Response> {
  const session=await dailyScope(request,env);
  if(isResponse(session)) return session;
  if(session.role!=="GERANT") return json({error:"GERANT_REQUIRED"},403);
  let input:unknown;
  try { input=await request.json(); } catch { return json({error:"REQUEST_INVALID"},400); }
  if(!object(input) || Object.keys(input).some(k=>!["sessionId","countedOpeningBalanceMga","expectedVersion"].includes(k)) ||
     typeof input.sessionId!=="string" || !UUID.test(input.sessionId) ||
     !isMGA(input.countedOpeningBalanceMga) ||
     !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion)<1)
    return json({error:"FINANCIAL_DAILY_OPENING_CONFIRMATION_INVALID"},400);
  const row=await env.DB.prepare(`SELECT store_id,status,opening_status,opening_balance_mga,version
    FROM financial_daily_sessions WHERE session_id=?1`)
    .bind(input.sessionId).first<{store_id:string;status:string;opening_status:string;opening_balance_mga:number;version:number}>();
  if(!row) return json({error:"FINANCIAL_DAILY_SESSION_NOT_FOUND"},404);
  if(!session.storeIds.includes(row.store_id)) return json({error:"STORE_ACCESS_DENIED"},403);
  if(row.status!=="OPEN" || !["PENDING_GERANT_CONFIRMATION","REJECTED"].includes(row.opening_status))
    return json({error:"FINANCIAL_DAILY_OPENING_NOT_CONFIRMABLE"},409);
  if(row.version!==input.expectedVersion) return json({error:"VERSION_CONFLICT"},409);
  const difference=Number(input.countedOpeningBalanceMga)-Number(row.opening_balance_mga);
  if(!Number.isSafeInteger(difference)) return json({error:"FINANCIAL_DAILY_OPENING_AMOUNT_INVALID"},400);
  const next=difference===0?"CONFIRMED":"PENDING_ADMIN_VALIDATION";
  const now=Math.floor(Date.now()/1000);
  await env.DB.batch([
    env.DB.prepare(`UPDATE financial_daily_sessions SET opening_status=?1,
      opening_counted_balance_mga=?2,opening_difference_mga=?3,opening_confirmed_by=?4,
      opening_confirmed_at=?5,opening_rejection_reason='',opening_validated_by=NULL,
      opening_validated_at=NULL,updated_at=?5,version=version+1
      WHERE session_id=?6 AND status='OPEN' AND opening_status=?7 AND version=?8`)
      .bind(next,input.countedOpeningBalanceMga,difference,session.principalId,now,
        input.sessionId,row.opening_status,input.expectedVersion),
    env.DB.prepare(`INSERT INTO financial_daily_session_events
      (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
      SELECT ?1,session_id,?2,?3,?4,?5 FROM financial_daily_sessions
      WHERE session_id=?6 AND opening_status=?7 AND version=?8`)
      .bind(crypto.randomUUID(),next==="CONFIRMED"?"OPENING_CONFIRMED":"OPENING_DISCREPANCY_REPORTED",
        session.principalId,now,JSON.stringify({countedOpeningBalanceMga:input.countedOpeningBalanceMga,
          expectedOpeningBalanceMga:row.opening_balance_mga,differenceMga:difference}),
        input.sessionId,next,Number(input.expectedVersion)+1)
  ]);
  const saved=await env.DB.prepare("SELECT opening_status,opening_difference_mga,version FROM financial_daily_sessions WHERE session_id=?1")
    .bind(input.sessionId).first<{opening_status:string;opening_difference_mga:number;version:number}>();
  if(!saved || saved.opening_status!==next || saved.version!==Number(input.expectedVersion)+1)
    return json({error:"VERSION_CONFLICT"},409);
  return json({status:next,sessionId:input.sessionId,differenceMga:saved.opening_difference_mga,version:saved.version});
}

/** ADMIN approves an opening discrepancy for a mandatory signed cash adjustment, or rejects it. */
export async function decideDailyFinancialOpening(request: Request, env: SyncEnv): Promise<Response> {
  const session=await dailyScope(request,env);
  if(isResponse(session)) return session;
  if(session.role!=="ADMIN") return json({error:"ADMIN_REQUIRED"},403);
  let input:unknown;
  try { input=await request.json(); } catch { return json({error:"REQUEST_INVALID"},400); }
  if(!object(input) || Object.keys(input).some(k=>!["sessionId","decision","reason","expectedVersion"].includes(k)) ||
     typeof input.sessionId!=="string" || !UUID.test(input.sessionId) ||
     !["APPROVE","REJECT"].includes(String(input.decision)) ||
     (input.reason!==undefined && (typeof input.reason!=="string" || input.reason.length>500)) ||
     (input.decision==="REJECT" && (typeof input.reason!=="string" || !input.reason.trim())) ||
     !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion)<2)
    return json({error:"FINANCIAL_DAILY_OPENING_DECISION_INVALID"},400);
  const row=await env.DB.prepare(`SELECT store_id,opening_status,opening_difference_mga,version
    FROM financial_daily_sessions WHERE session_id=?1`)
    .bind(input.sessionId).first<{store_id:string;opening_status:string;opening_difference_mga:number|null;version:number}>();
  if(!row) return json({error:"FINANCIAL_DAILY_SESSION_NOT_FOUND"},404);
  if(!session.storeIds.includes(row.store_id)) return json({error:"STORE_ACCESS_DENIED"},403);
  if(row.opening_status!=="PENDING_ADMIN_VALIDATION" || row.version!==input.expectedVersion)
    return json({error:"VERSION_CONFLICT"},409);
  const approve=input.decision==="APPROVE";
  const status=approve?"PENDING_CASH_ADJUSTMENT":"REJECTED";
  const event=approve?"OPENING_ADMIN_APPROVED":"OPENING_ADMIN_REJECTED";
  const now=Math.floor(Date.now()/1000);
  await env.DB.batch([
    env.DB.prepare(`UPDATE financial_daily_sessions SET opening_status=?1,opening_validated_by=?2,
      opening_validated_at=?3,opening_rejection_reason=?4,updated_at=?3,version=version+1
      WHERE session_id=?5 AND opening_status='PENDING_ADMIN_VALIDATION' AND version=?6`)
      .bind(status,session.principalId,now,approve?"":String(input.reason??"").trim(),input.sessionId,input.expectedVersion),
    env.DB.prepare(`INSERT INTO financial_daily_session_events
      (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
      SELECT ?1,session_id,?2,?3,?4,?5 FROM financial_daily_sessions
      WHERE session_id=?6 AND opening_status=?7 AND version=?8`)
      .bind(crypto.randomUUID(),event,session.principalId,now,
        JSON.stringify({reason:typeof input.reason==="string"?input.reason.trim():""}),
        input.sessionId,status,Number(input.expectedVersion)+1)
  ]);
  const saved=await env.DB.prepare("SELECT opening_status,version FROM financial_daily_sessions WHERE session_id=?1")
    .bind(input.sessionId).first<{opening_status:string;version:number}>();
  if(!saved || saved.opening_status!==status || saved.version!==Number(input.expectedVersion)+1)
    return json({error:"VERSION_CONFLICT"},409);
  return json({status:saved.opening_status,sessionId:input.sessionId,version:saved.version});
}

/** ADMIN applies the mandatory opening adjustment and unblocks the account only after readback. */
export async function recordDailyOpeningAdjustment(request: Request, env: SyncEnv): Promise<Response> {
  const session=await dailyScope(request,env);
  if(isResponse(session)) return session;
  if(session.role!=="ADMIN") return json({error:"ADMIN_REQUIRED"},403);
  let input:unknown;
  try { input=await request.json(); } catch { return json({error:"REQUEST_INVALID"},400); }
  if(!object(input) || Object.keys(input).some(k=>!["sessionId","idempotencyKey","reason","expectedVersion"].includes(k)) ||
     typeof input.sessionId!=="string" || !UUID.test(input.sessionId) ||
     typeof input.idempotencyKey!=="string" || !UUID.test(input.idempotencyKey) ||
     typeof input.reason!=="string" || !input.reason.trim() || input.reason.length>500 ||
     !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion)<2)
    return json({error:"FINANCIAL_OPENING_ADJUSTMENT_INVALID"},400);
  const replay=await env.DB.prepare(`SELECT adjustment_id,session_id,adjustment_phase,amount_mga,direction,reason
    FROM financial_cash_adjustments WHERE idempotency_key=?1`)
    .bind(input.idempotencyKey).first<{adjustment_id:string;session_id:string;adjustment_phase:string;amount_mga:number;direction:string;reason:string}>();
  if(replay) {
    if(replay.session_id!==input.sessionId || replay.adjustment_phase!=="OPENING" || replay.reason!==input.reason.trim())
      return json({error:"IDEMPOTENCY_KEY_REUSED"},409);
    return json({status:"APPLIED",adjustmentId:replay.adjustment_id,replayed:true,amountMga:replay.amount_mga,direction:replay.direction});
  }
  const row=await env.DB.prepare(`SELECT d.store_id,d.account_id,d.opening_status,d.opening_difference_mga,
      d.opening_counted_balance_mga,d.version,a.account_type,a.status AS account_status
    FROM financial_daily_sessions d JOIN financial_accounts a
      ON a.account_id=d.account_id AND a.store_id=d.store_id WHERE d.session_id=?1`)
    .bind(input.sessionId).first<{store_id:string;account_id:string;opening_status:string;opening_difference_mga:number|null;
      opening_counted_balance_mga:number|null;version:number;account_type:string;account_status:string}>();
  if(!row) return json({error:"FINANCIAL_DAILY_SESSION_NOT_FOUND"},404);
  if(!session.storeIds.includes(row.store_id)) return json({error:"STORE_ACCESS_DENIED"},403);
  if(row.opening_status!=="PENDING_CASH_ADJUSTMENT" || row.version!==input.expectedVersion)
    return json({error:"VERSION_CONFLICT"},409);
  if(row.account_status!=="ACTIVE") return json({error:"FINANCIAL_ACCOUNT_NOT_ACTIVE"},409);
  const difference=Number(row.opening_difference_mga);
  if(!Number.isSafeInteger(difference) || difference===0 || row.opening_counted_balance_mga===null)
    return json({error:"FINANCIAL_OPENING_ADJUSTMENT_NOT_REQUIRED"},409);
  const amount=Math.abs(difference),direction=difference>0?"INFLOW":"OUTFLOW";
  if(!Number.isSafeInteger(amount) || amount<1) return json({error:"FINANCIAL_OPENING_ADJUSTMENT_AMOUNT_INVALID"},400);
  const adjustmentId=crypto.randomUUID(),transactionId=crypto.randomUUID(),now=Math.floor(Date.now()/1000);
  const method=row.account_type;
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO financial_cash_adjustments
        (adjustment_id,session_id,adjustment_phase,store_id,account_id,difference_mga,amount_mga,direction,
         reason,expected_session_version,idempotency_key,created_by,created_at)
        VALUES(?1,?2,'OPENING',?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)`)
        .bind(adjustmentId,input.sessionId,row.store_id,row.account_id,difference,amount,direction,
          input.reason.trim(),input.expectedVersion,input.idempotencyKey,session.principalId,now),
      env.DB.prepare(`INSERT INTO financial_transactions
        (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,
         payment_method,payment_category,source_type,source_id,idempotency_key,description,
         status,occurred_at,created_by,created_at)
        VALUES(?1,?2,?3,'CASH_ADJUSTMENT',?4,?5,?6,?6,'CASH_ADJUSTMENT',?7,?8,?9,
         'CONFIRMED',?10,?11,?10)`)
        .bind(transactionId,row.store_id,row.account_id,direction,amount,method,adjustmentId,
          input.idempotencyKey,input.reason.trim(),now,session.principalId),
      env.DB.prepare(`UPDATE financial_daily_sessions SET opening_balance_mga=opening_counted_balance_mga,
        expected_balance_mga=opening_counted_balance_mga,opening_difference_mga=0,opening_status='CONFIRMED',
        opening_validated_by=?1,opening_validated_at=?2,updated_at=?2,version=version+1
        WHERE session_id=?3 AND status='OPEN' AND opening_status='PENDING_CASH_ADJUSTMENT'
          AND version=?4 AND opening_difference_mga=?5`)
        .bind(session.principalId,now,input.sessionId,input.expectedVersion,difference),
      env.DB.prepare(`INSERT INTO financial_daily_session_events
        (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
        SELECT ?1,session_id,'CASH_ADJUSTMENT_APPLIED',?2,?3,?4
        FROM financial_daily_sessions WHERE session_id=?5 AND opening_status='CONFIRMED'
          AND version=?6 AND opening_difference_mga=0`)
        .bind(crypto.randomUUID(),session.principalId,now,
          JSON.stringify({phase:"OPENING",adjustmentId,amountMga:amount,direction,reason:input.reason.trim()}),
          input.sessionId,Number(input.expectedVersion)+1)
    ]);
  } catch {
    const existing=await env.DB.prepare(`SELECT adjustment_id,session_id,adjustment_phase,amount_mga,direction,reason
      FROM financial_cash_adjustments WHERE idempotency_key=?1`)
      .bind(input.idempotencyKey).first<{adjustment_id:string;session_id:string;adjustment_phase:string;amount_mga:number;direction:string;reason:string}>();
    if(existing && existing.session_id===input.sessionId && existing.adjustment_phase==="OPENING" && existing.reason===input.reason.trim())
      return json({status:"APPLIED",adjustmentId:existing.adjustment_id,replayed:true,amountMga:existing.amount_mga,direction:existing.direction});
    return json({error:"FINANCIAL_OPENING_ADJUSTMENT_CONFLICT"},409);
  }
  const saved=await env.DB.prepare("SELECT opening_status,version,opening_difference_mga FROM financial_daily_sessions WHERE session_id=?1")
    .bind(input.sessionId).first<{opening_status:string;version:number;opening_difference_mga:number}>();
  if(!saved || saved.opening_status!=="CONFIRMED" || saved.version!==Number(input.expectedVersion)+1 || saved.opening_difference_mga!==0)
    return json({error:"FINANCIAL_OPENING_ADJUSTMENT_READBACK_FAILED"},409);
  return json({status:"APPLIED",adjustmentId,amountMga:amount,direction,version:saved.version});
}


/** ADMIN sets the immutable initial balance exactly once for a newly created account. */
export async function setFinancialAccountOpeningBalance(request: Request, env: SyncEnv): Promise<Response> {
  const session=await getSession(request,env);
  if(isResponse(session)) return session;
  if(session.role!=="ADMIN") return json({error:"ADMIN_REQUIRED"},403);
  let input:unknown;
  try { input=await request.json(); } catch { return json({error:"REQUEST_INVALID"},400); }
  if(!object(input) || Object.keys(input).some(k=>!["accountId","storeId","amountMga","reason","idempotencyKey","expectedVersion"].includes(k)) ||
     typeof input.accountId!=="string" || !UUID.test(input.accountId) ||
     typeof input.storeId!=="string" || !STORE_IDS.has(input.storeId) || !session.storeIds.includes(input.storeId) ||
     !isMGA(input.amountMga) || typeof input.reason!=="string" || !input.reason.trim() || input.reason.length>500 ||
     typeof input.idempotencyKey!=="string" || !UUID.test(input.idempotencyKey) ||
     !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion)<1)
    return json({error:"FINANCIAL_ACCOUNT_OPENING_INVALID"},400);
  const replay=await env.DB.prepare(`SELECT opening_id,account_id,store_id,amount_mga,reason
    FROM financial_account_openings WHERE idempotency_key=?1`)
    .bind(input.idempotencyKey).first<{opening_id:string;account_id:string;store_id:string;amount_mga:number;reason:string}>();
  if(replay) {
    if(replay.account_id!==input.accountId || replay.store_id!==input.storeId ||
       replay.amount_mga!==input.amountMga || replay.reason!==input.reason.trim())
      return json({error:"IDEMPOTENCY_KEY_REUSED"},409);
    return json({status:"SET",openingId:replay.opening_id,replayed:true,amountMga:replay.amount_mga});
  }
  const account=await env.DB.prepare(`SELECT account_type,status,opening_balance_status,version
    FROM financial_accounts WHERE account_id=?1 AND store_id=?2`)
    .bind(input.accountId,input.storeId).first<{account_type:string;status:string;opening_balance_status:string;version:number}>();
  if(!account) return json({error:"FINANCIAL_ACCOUNT_NOT_FOUND"},404);
  if(account.status!=="ACTIVE" || account.opening_balance_status!=="PENDING_ADMIN")
    return json({error:"FINANCIAL_ACCOUNT_OPENING_ALREADY_SET_OR_INACTIVE"},409);
  if(account.version!==input.expectedVersion) return json({error:"VERSION_CONFLICT"},409);
  const openingId=crypto.randomUUID(),transactionId=crypto.randomUUID(),now=Math.floor(Date.now()/1000);
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO financial_account_openings
        (opening_id,account_id,store_id,amount_mga,reason,expected_account_version,idempotency_key,created_by,created_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)`)
        .bind(openingId,input.accountId,input.storeId,input.amountMga,input.reason.trim(),
          input.expectedVersion,input.idempotencyKey,session.principalId,now),
      env.DB.prepare(`INSERT INTO financial_transactions
        (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
         payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
        VALUES(?1,?2,?3,'OPENING_BALANCE','INFLOW',?4,?5,?5,'OPENING_BALANCE',?6,?7,?8,
         'CONFIRMED',?9,?10,?9)`)
        .bind(transactionId,input.storeId,input.accountId,input.amountMga,account.account_type,
          openingId,input.idempotencyKey,input.reason.trim(),now,session.principalId),
      env.DB.prepare(`UPDATE financial_accounts SET opening_balance_status='SET',opening_balance_mga=?1,
        opening_balance_reason=?2,opening_balance_set_by=?3,opening_balance_set_at=?4,
        updated_at=?4,version=version+1 WHERE account_id=?5 AND store_id=?6
        AND opening_balance_status='PENDING_ADMIN' AND version=?7`)
        .bind(input.amountMga,input.reason.trim(),session.principalId,now,input.accountId,input.storeId,input.expectedVersion)
    ]);
  } catch {
    const existing=await env.DB.prepare(`SELECT opening_id,account_id,store_id,amount_mga,reason
      FROM financial_account_openings WHERE idempotency_key=?1`)
      .bind(input.idempotencyKey).first<{opening_id:string;account_id:string;store_id:string;amount_mga:number;reason:string}>();
    if(existing && existing.account_id===input.accountId && existing.store_id===input.storeId &&
       existing.amount_mga===input.amountMga && existing.reason===input.reason.trim())
      return json({status:"SET",openingId:existing.opening_id,replayed:true,amountMga:existing.amount_mga});
    return json({error:"FINANCIAL_ACCOUNT_OPENING_CONFLICT"},409);
  }
  const saved=await env.DB.prepare(`SELECT opening_balance_status,opening_balance_mga,version
    FROM financial_accounts WHERE account_id=?1 AND store_id=?2`)
    .bind(input.accountId,input.storeId).first<{opening_balance_status:string;opening_balance_mga:number;version:number}>();
  if(!saved || saved.opening_balance_status!=="SET" || saved.opening_balance_mga!==input.amountMga ||
     saved.version!==Number(input.expectedVersion)+1)
    return json({error:"FINANCIAL_ACCOUNT_OPENING_READBACK_FAILED"},409);
  return json({status:"SET",openingId,amountMga:saved.opening_balance_mga,version:saved.version});
}

/** ADMIN corrects an immutable opening with a separate signed CASH_ADJUSTMENT source. */
export async function correctFinancialAccountOpening(request: Request, env: SyncEnv): Promise<Response> {
  const session=await getSession(request,env);
  if(isResponse(session)) return session;
  if(session.role!=="ADMIN") return json({error:"ADMIN_REQUIRED"},403);
  let input:unknown;
  try { input=await request.json(); } catch { return json({error:"REQUEST_INVALID"},400); }
  if(!object(input) || Object.keys(input).some(k=>!["accountId","storeId","deltaMga","reason","idempotencyKey","expectedVersion"].includes(k)) ||
     typeof input.accountId!=="string" || !UUID.test(input.accountId) ||
     typeof input.storeId!=="string" || !STORE_IDS.has(input.storeId) || !session.storeIds.includes(input.storeId) ||
     !Number.isSafeInteger(input.deltaMga) || Number(input.deltaMga)===0 ||
     Math.abs(Number(input.deltaMga))>Number.MAX_SAFE_INTEGER ||
     typeof input.reason!=="string" || !input.reason.trim() || input.reason.length>500 ||
     typeof input.idempotencyKey!=="string" || !UUID.test(input.idempotencyKey) ||
     !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion)<2)
    return json({error:"FINANCIAL_ACCOUNT_OPENING_CORRECTION_INVALID"},400);
  const replay=await env.DB.prepare(`SELECT correction_id,account_id,store_id,delta_mga,reason
    FROM financial_account_opening_corrections WHERE idempotency_key=?1`)
    .bind(input.idempotencyKey).first<{correction_id:string;account_id:string;store_id:string;delta_mga:number;reason:string}>();
  if(replay) {
    if(replay.account_id!==input.accountId || replay.store_id!==input.storeId ||
       replay.delta_mga!==input.deltaMga || replay.reason!==input.reason.trim())
      return json({error:"IDEMPOTENCY_KEY_REUSED"},409);
    return json({status:"APPLIED",correctionId:replay.correction_id,deltaMga:replay.delta_mga,replayed:true});
  }
  const account=await env.DB.prepare(`SELECT account_type,status,opening_balance_status,version
    FROM financial_accounts WHERE account_id=?1 AND store_id=?2`)
    .bind(input.accountId,input.storeId).first<{account_type:string;status:string;opening_balance_status:string;version:number}>();
  if(!account) return json({error:"FINANCIAL_ACCOUNT_NOT_FOUND"},404);
  if(account.status!=="ACTIVE" || account.opening_balance_status!=="SET")
    return json({error:"FINANCIAL_ACCOUNT_OPENING_NOT_SET_OR_INACTIVE"},409);
  if(account.version!==input.expectedVersion) return json({error:"VERSION_CONFLICT"},409);
  const day=madagascarDay();
  const daily=await env.DB.prepare(`SELECT session_id,status,opening_status,version
    FROM financial_daily_sessions WHERE account_id=?1 AND store_id=?2 AND business_date=?3
      AND NOT EXISTS (SELECT 1 FROM financial_daily_sessions child WHERE child.reopened_from_session_id=financial_daily_sessions.session_id)
    LIMIT 1`).bind(input.accountId,input.storeId,day.date)
    .first<{session_id:string;status:string;opening_status:string;version:number}>();
  if(daily && (daily.status!=="OPEN" || daily.opening_status!=="CONFIRMED"))
    return json({error:"FINANCIAL_DAILY_SESSION_CLOSED_OR_OPENING_UNCONFIRMED"},409);
  const sessionId=daily?.session_id??null,sessionVersion=daily?.version??null;
  const delta=Number(input.deltaMga),amount=Math.abs(delta),direction=delta>0?"INFLOW":"OUTFLOW";
  const correctionId=crypto.randomUUID(),transactionId=crypto.randomUUID(),now=Math.floor(Date.now()/1000);
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO financial_account_opening_corrections
        (correction_id,account_id,store_id,session_id,delta_mga,amount_mga,direction,reason,
         expected_account_version,expected_session_version,idempotency_key,created_by,created_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)`)
        .bind(correctionId,input.accountId,input.storeId,sessionId,delta,amount,direction,input.reason.trim(),
          input.expectedVersion,sessionVersion,input.idempotencyKey,session.principalId,now),
      env.DB.prepare(`INSERT INTO financial_transactions
        (transaction_id,store_id,account_id,transaction_type,direction,amount_mga,payment_method,
         payment_category,source_type,source_id,idempotency_key,description,status,occurred_at,created_by,created_at)
        VALUES(?1,?2,?3,'CASH_ADJUSTMENT',?4,?5,?6,?6,'OPENING_BALANCE',?7,?8,?9,
         'CONFIRMED',?10,?11,?10)`)
        .bind(transactionId,input.storeId,input.accountId,direction,amount,account.account_type,
          correctionId,input.idempotencyKey,input.reason.trim(),now,session.principalId),
      env.DB.prepare(`UPDATE financial_accounts SET version=version+1,updated_at=?1
        WHERE account_id=?2 AND store_id=?3 AND version=?4 AND opening_balance_status='SET'`)
        .bind(now,input.accountId,input.storeId,input.expectedVersion),
      ...(sessionId ? [env.DB.prepare(`INSERT INTO financial_daily_session_events
        (event_id,session_id,event_type,actor_principal_id,occurred_at,metadata_json)
        SELECT ?1,session_id,'CASH_ADJUSTMENT_APPLIED',?2,?3,?4
        FROM financial_daily_sessions WHERE session_id=?5 AND version=?6`)
        .bind(crypto.randomUUID(),session.principalId,now,
          JSON.stringify({phase:"OPENING_CORRECTION",correctionId,deltaMga:delta,reason:input.reason.trim()}),
          sessionId,Number(sessionVersion)+1)] : [])
    ]);
  } catch {
    const existing=await env.DB.prepare(`SELECT correction_id,account_id,store_id,delta_mga,reason
      FROM financial_account_opening_corrections WHERE idempotency_key=?1`)
      .bind(input.idempotencyKey).first<{correction_id:string;account_id:string;store_id:string;delta_mga:number;reason:string}>();
    if(existing && existing.account_id===input.accountId && existing.store_id===input.storeId &&
       existing.delta_mga===input.deltaMga && existing.reason===input.reason.trim())
      return json({status:"APPLIED",correctionId:existing.correction_id,deltaMga:existing.delta_mga,replayed:true});
    return json({error:"FINANCIAL_ACCOUNT_OPENING_CORRECTION_CONFLICT"},409);
  }
  const saved=await env.DB.prepare("SELECT version,opening_balance_status FROM financial_accounts WHERE account_id=?1 AND store_id=?2")
    .bind(input.accountId,input.storeId).first<{version:number;opening_balance_status:string}>();
  if(!saved || saved.version!==Number(input.expectedVersion)+1 || saved.opening_balance_status!=="SET")
    return json({error:"FINANCIAL_ACCOUNT_OPENING_CORRECTION_READBACK_FAILED"},409);
  return json({status:"APPLIED",correctionId,deltaMga:delta,direction,amountMga:amount,version:saved.version});
}
