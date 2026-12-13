import application from "../src/index";
import { prepareSecurityAuditEvent } from "../src/audit";
import { decodeBase64Url, sha256Hex } from "../src/crypto";
import { derivePasswordVerifier } from "../src/owner-bootstrap";

interface Env {
  DB: D1Database;
  FANEVA_ENVIRONMENT: string;
  FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN?: string;
}

const DATABASE_NAME = "faneva-v2-disposable-47779880941-1";
const DATABASE_ID = "60017657-0fd2-43c7-89d4-cad3be6ebaec";
const ROUTE = "/__internal/disposable/admin-quarantine";
const GERANT_FIXTURE_ROUTE = "/__internal/disposable/gerant-fixture";
const GERANT_CLEANUP_ROUTE = "/__internal/disposable/gerant-cleanup";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function quarantineAdmin(request: Request, env: Env): Promise<Response> {
  if (env.FANEVA_ENVIRONMENT !== "staging") return json({ error: "STAGING_ONLY" }, 503);
  const expectedToken = env.FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN;
  const suppliedToken = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "UNAUTHORIZED" }, 401);

  let input: { databaseName?: unknown; databaseId?: unknown; principalId?: unknown };
  try { input = await request.json() as typeof input; }
  catch { return json({ error: "REQUEST_INVALID" }, 400); }
  if (input.databaseName !== DATABASE_NAME || input.databaseId !== DATABASE_ID ||
      typeof input.principalId !== "string" || !/^usr_[a-f0-9]{32}$/i.test(input.principalId)) {
    return json({ error: "DISPOSABLE_TARGET_OR_PRINCIPAL_INVALID" }, 409);
  }

  const activeAdmins = await env.DB.prepare(
    "SELECT principal_id FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE'",
  ).all<{ principal_id: string }>();
  if (activeAdmins.results?.length !== 1 || activeAdmins.results[0].principal_id !== input.principalId) {
    return json({ error: "ACTIVE_ADMIN_PREFLIGHT_MISMATCH" }, 409);
  }

  const now = Math.floor(Date.now() / 1000);
  const eventId = "evt_" + crypto.randomUUID().replace(/-/g, "");
  const auditStatement = await prepareSecurityAuditEvent(env, {
    eventId,
    eventType: "ADMIN_TEST_PRINCIPAL_DISABLED",
    occurredAt: now,
    outcome: "SUCCESS",
    metadata: {
      action: "DISABLE_TEST_ADMIN",
      targetPrincipalId: input.principalId,
      sessionRevocationScope: "ALL_UNREVOKED_SESSIONS",
    },
  }, {
    targetPrincipalId: input.principalId,
    targetPrincipalStatus: "DISABLED",
    targetPrincipalHasNoActiveSessions: true,
  });

  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE auth_principals SET status='DISABLED'
      WHERE principal_id=?1 AND role='ADMIN' AND status='ACTIVE'
      AND (SELECT COUNT(*) FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE')=1`)
      .bind(input.principalId),
    env.DB.prepare(`UPDATE auth_sessions SET revoked_at=?1
      WHERE principal_id=?2 AND revoked_at IS NULL
      AND EXISTS(SELECT 1 FROM auth_principals WHERE principal_id=?2 AND role='ADMIN' AND status='DISABLED')`)
      .bind(now, input.principalId),
    auditStatement,
    // Force D1.batch to roll back if the guarded audit INSERT did not persist.
    env.DB.prepare(`SELECT CASE WHEN EXISTS(
      SELECT 1 FROM security_audit_events WHERE event_id=?1
    ) THEN 1 ELSE json('FANEVA_AUDIT_EVENT_REQUIRED') END AS audit_assertion`)
      .bind(eventId),
  ]);

  if ((results[0]?.meta?.changes ?? 0) !== 1) return json({ error: "ADMIN_DISABLE_COMPARE_AND_SET_FAILED" }, 409);
  const event = await env.DB.prepare(
    "SELECT event_type,outcome,metadata_json FROM security_audit_events WHERE event_id=?1",
  ).bind(eventId).first<{ event_type: string; outcome: string; metadata_json: string }>();
  const principal = await env.DB.prepare(
    "SELECT status FROM auth_principals WHERE principal_id=?1 AND role='ADMIN'",
  ).bind(input.principalId).first<{ status: string }>();
  const remainingSessions = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM auth_sessions WHERE principal_id=?1 AND revoked_at IS NULL",
  ).bind(input.principalId).first<{ count: number }>();

  if (principal?.status !== "DISABLED" || Number(remainingSessions?.count ?? -1) !== 0 ||
      event?.event_type !== "ADMIN_TEST_PRINCIPAL_DISABLED" || event.outcome !== "SUCCESS") {
    return json({ error: "ADMIN_QUARANTINE_POSTCONDITION_FAILED" }, 500);
  }

  return json({
    result: "SUCCESS",
    principalStatus: "DISABLED",
    sessionsRevoked: Number(results[1]?.meta?.changes ?? 0),
    auditEventPersisted: true,
  });
}


async function createGerantFixture(request: Request, env: Env): Promise<Response> {
  if (env.FANEVA_ENVIRONMENT !== "staging") return json({ error: "STAGING_ONLY" }, 503);
  const expectedToken = env.FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN;
  const suppliedToken = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "UNAUTHORIZED" }, 401);
  let input: {
    databaseName?: unknown; databaseId?: unknown; principalId?: unknown; username?: unknown;
    password?: unknown; deviceId?: unknown; publicKeySpkiB64Url?: unknown; grantedByPrincipalId?: unknown;
  };
  try { input = await request.json() as typeof input; } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  if (input.databaseName !== DATABASE_NAME || input.databaseId !== DATABASE_ID ||
      typeof input.principalId !== "string" || !/^usr_[a-f0-9]{32}_gerant$/.test(input.principalId) ||
      typeof input.username !== "string" || !/^rt_gerant_[a-z0-9]{12}$/.test(input.username) ||
      typeof input.password !== "string" || input.password.length < 12 || input.password.length > 128 ||
      typeof input.deviceId !== "string" || !/^dev_[a-f0-9]{64}$/.test(input.deviceId) ||
      typeof input.publicKeySpkiB64Url !== "string" || input.publicKeySpkiB64Url.length > 1024 ||
      typeof input.grantedByPrincipalId !== "string" || !/^usr_[a-f0-9]{32}$/.test(input.grantedByPrincipalId)) {
    return json({ error: "GERANT_FIXTURE_INPUT_INVALID" }, 400);
  }
  let publicKey: Uint8Array;
  try { publicKey = decodeBase64Url(input.publicKeySpkiB64Url); }
  catch { return json({ error: "GERANT_FIXTURE_PUBLIC_KEY_INVALID" }, 400); }
  if ("dev_" + await sha256Hex(publicKey) !== input.deviceId) {
    return json({ error: "GERANT_FIXTURE_DEVICE_FINGERPRINT_MISMATCH" }, 409);
  }
  const [activeAdmin, existingPrincipal, existingDevice, existingUsername] = await Promise.all([
    env.DB.prepare("SELECT principal_id FROM auth_principals WHERE principal_id=?1 AND role='ADMIN' AND status='ACTIVE'")
      .bind(input.grantedByPrincipalId).first<{ principal_id: string }>(),
    env.DB.prepare("SELECT principal_id FROM auth_principals WHERE principal_id=?1")
      .bind(input.principalId).first<{ principal_id: string }>(),
    env.DB.prepare("SELECT device_id FROM device_registry WHERE device_id=?1")
      .bind(input.deviceId).first<{ device_id: string }>(),
    env.DB.prepare("SELECT principal_id FROM auth_principals WHERE username_normalized=?1")
      .bind(input.username).first<{ principal_id: string }>(),
  ]);
  if (!activeAdmin || existingPrincipal || existingDevice || existingUsername) {
    return json({ error: "GERANT_FIXTURE_PREFLIGHT_FAILED" }, 409);
  }
  const now = Math.floor(Date.now() / 1000);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const saltB64Url = btoa(String.fromCharCode(...salt)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const passwordHash = await derivePasswordVerifier(input.password, salt);
  const eventId = "evt_" + crypto.randomUUID().replace(/-/g, "");
  const audit = await prepareSecurityAuditEvent(env, {
    eventId, eventType: "DISPOSABLE_GERANT_FIXTURE_CREATED", occurredAt: now,
    actorPrincipalId: input.grantedByPrincipalId, targetDeviceId: input.deviceId,
    requestId: "disposable-gerant-fixture-create", outcome: "SUCCESS",
    metadata: { role: "GERANT", storeId: "A1", scope: "DISPOSABLE_ONLY" },
  }, { actorPrincipalActive: true, targetDeviceStatus: "ACTIVE" });
  const results = await env.DB.batch([
    env.DB.prepare("INSERT INTO auth_principals (principal_id,username_normalized,password_hash,status,created_at,created_by_bootstrap_id,role,display_name,password_salt_b64url,failed_login_attempts,locked_until,password_hash_iterations) VALUES (?1,?2,?3,'ACTIVE',?4,NULL,'GERANT','Disposable Roundtrip GERANT',?5,0,NULL,100000)")
      .bind(input.principalId, input.username, passwordHash, now, saltB64Url),
    env.DB.prepare("INSERT INTO auth_store_grants(principal_id,store_id,granted_at,granted_by_principal_id) VALUES(?1,'A1',?2,?3)")
      .bind(input.principalId, now, input.grantedByPrincipalId),
    env.DB.prepare("INSERT INTO device_registry (device_id,public_key_spki_b64url,key_algorithm,status,key_version,enrolled_at,revoked_at,created_at) VALUES (?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3,NULL,?3)")
      .bind(input.deviceId, input.publicKeySpkiB64Url, now),
    audit,
    env.DB.prepare("SELECT CASE WHEN EXISTS(SELECT 1 FROM security_audit_events WHERE event_id=?1) THEN 1 ELSE json('FANEVA_GERANT_AUDIT_EVENT_REQUIRED') END AS audit_assertion").bind(eventId),
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1 ||
      (results[1]?.meta?.changes ?? 0) !== 1 ||
      (results[2]?.meta?.changes ?? 0) !== 1) {
    return json({ error: "GERANT_FIXTURE_CREATE_FAILED" }, 500);
  }
  const grantCount = await env.DB.prepare("SELECT COUNT(*) AS count FROM auth_store_grants WHERE principal_id=?1")
    .bind(input.principalId).first<{ count: number }>();
  if (Number(grantCount?.count ?? -1) !== 1) return json({ error: "GERANT_FIXTURE_GRANT_SCOPE_FAILED" }, 500);
  return json({ result: "SUCCESS", role: "GERANT", storeIds: ["A1"], deviceStatus: "ACTIVE" });
}

async function cleanupGerantFixture(request: Request, env: Env): Promise<Response> {
  if (env.FANEVA_ENVIRONMENT !== "staging") return json({ error: "STAGING_ONLY" }, 503);
  const expectedToken = env.FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN;
  const suppliedToken = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "UNAUTHORIZED" }, 401);
  let input: { databaseName?: unknown; databaseId?: unknown; principalId?: unknown; deviceId?: unknown };
  try { input = await request.json() as typeof input; } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  if (input.databaseName !== DATABASE_NAME || input.databaseId !== DATABASE_ID ||
      typeof input.principalId !== "string" || !/^usr_[a-f0-9]{32}_gerant$/.test(input.principalId) ||
      typeof input.deviceId !== "string" || !/^dev_[a-f0-9]{64}$/.test(input.deviceId)) {
    return json({ error: "GERANT_CLEANUP_INPUT_INVALID" }, 400);
  }
  const [principal, device] = await Promise.all([
    env.DB.prepare("SELECT role,status,username_normalized FROM auth_principals WHERE principal_id=?1")
      .bind(input.principalId).first<{ role: string; status: string; username_normalized: string }>(),
    env.DB.prepare("SELECT status FROM device_registry WHERE device_id=?1")
      .bind(input.deviceId).first<{ status: string }>(),
  ]);
  if (!principal && !device) return json({ result: "NO_FIXTURE", principalStatus: "ABSENT", deviceStatus: "ABSENT" });
  if (!principal || !device || principal.role !== "GERANT" ||
      !principal.username_normalized.startsWith("rt_gerant_") ||
      !["ACTIVE", "DISABLED"].includes(principal.status) ||
      !["ACTIVE", "REVOKED"].includes(device.status)) {
    return json({ error: "GERANT_CLEANUP_ANCHOR_MISMATCH" }, 409);
  }
  const existingEvent = await env.DB.prepare(
    "SELECT event_id FROM security_audit_events WHERE event_type='DISPOSABLE_GERANT_FIXTURE_CLEANED' AND actor_principal_id=?1 AND target_device_id=?2",
  ).bind(input.principalId, input.deviceId).first<{ event_id: string }>();
  let sessionsRevoked = 0;
  if (!existingEvent) {
    const now = Math.floor(Date.now() / 1000);
    const eventId = "evt_" + crypto.randomUUID().replace(/-/g, "");
    const audit = await prepareSecurityAuditEvent(env, {
      eventId, eventType: "DISPOSABLE_GERANT_FIXTURE_CLEANED", occurredAt: now,
      actorPrincipalId: input.principalId, targetDeviceId: input.deviceId,
      requestId: "disposable-gerant-fixture-cleanup", outcome: "SUCCESS",
      metadata: { principalStatus: "DISABLED", deviceStatus: "REVOKED", scope: "DISPOSABLE_ONLY" },
    }, { targetDeviceStatus: "REVOKED", targetPrincipalId: input.principalId, targetPrincipalHasNoActiveSessions: true });
    const results = await env.DB.batch([
      env.DB.prepare("UPDATE auth_sessions SET revoked_at=?1 WHERE principal_id=?2 AND revoked_at IS NULL")
        .bind(now, input.principalId),
      env.DB.prepare("DELETE FROM auth_store_grants WHERE principal_id=?1")
        .bind(input.principalId),
      env.DB.prepare("UPDATE auth_principals SET status='DISABLED' WHERE principal_id=?1 AND role='GERANT' AND status='ACTIVE'")
        .bind(input.principalId),
      env.DB.prepare("UPDATE device_registry SET status='REVOKED',revoked_at=?1 WHERE device_id=?2 AND status='ACTIVE'")
        .bind(now, input.deviceId),
      audit,
      env.DB.prepare("SELECT CASE WHEN EXISTS(SELECT 1 FROM security_audit_events WHERE event_id=?1) THEN 1 ELSE json('FANEVA_GERANT_CLEANUP_AUDIT_REQUIRED') END AS audit_assertion").bind(eventId),
    ]);
    sessionsRevoked = Number(results[0]?.meta?.changes ?? 0);
  }
  const [finalPrincipal, finalDevice, remainingSessions, remainingGrants] = await Promise.all([
    env.DB.prepare("SELECT status FROM auth_principals WHERE principal_id=?1")
      .bind(input.principalId).first<{ status: string }>(),
    env.DB.prepare("SELECT status FROM device_registry WHERE device_id=?1")
      .bind(input.deviceId).first<{ status: string }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM auth_sessions WHERE principal_id=?1 AND revoked_at IS NULL")
      .bind(input.principalId).first<{ count: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM auth_store_grants WHERE principal_id=?1")
      .bind(input.principalId).first<{ count: number }>(),
  ]);
  if (finalPrincipal?.status !== "DISABLED" || finalDevice?.status !== "REVOKED" ||
      Number(remainingSessions?.count ?? -1) !== 0 || Number(remainingGrants?.count ?? -1) !== 0) {
    return json({ error: "GERANT_CLEANUP_POSTCONDITION_FAILED" }, 500);
  }
  return json({ result: "SUCCESS", principalStatus: "DISABLED", deviceStatus: "REVOKED",
    sessionsRevoked, auditEventPersisted: true });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      if (env.FANEVA_ENVIRONMENT !== "staging") return json({ error: "STAGING_ONLY" }, 503);
      return json({ ok: true, environment: "staging", mode: "disposable-roundtrip-local-preview" });
    }
    if (request.method === "POST" && url.pathname === ROUTE) return quarantineAdmin(request, env);
    if (request.method === "POST" && url.pathname === GERANT_FIXTURE_ROUTE) return createGerantFixture(request, env);
    if (request.method === "POST" && url.pathname === GERANT_CLEANUP_ROUTE) return cleanupGerantFixture(request, env);
    if (url.pathname.startsWith("/__internal/")) return json({ error: "NOT_FOUND" }, 404);
    return application.fetch(request, env, ctx);
  },
};
