import application from "../src/index";
import { prepareSecurityAuditEvent } from "../src/audit";
import {
  derivePasswordVerifier, encodePasswordSalt, generatePasswordSalt, PASSWORD_PBKDF2_ITERATIONS,
} from "../src/owner-bootstrap";

interface Env {
  DB: D1Database;
  FANEVA_ENVIRONMENT: string;
  FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN?: string;
}

const DATABASE_NAME = "faneva-v2-disposable-47779880941-1";
const DATABASE_ID = "60017657-0fd2-43c7-89d4-cad3be6ebaec";
const ADMIN_QUARANTINE_ROUTE = "/__internal/disposable/admin-quarantine";
const GERANT_FIXTURE_ROUTE = "/__internal/disposable/gerant-fixture";
const GERANT_CLEANUP_ROUTE = "/__internal/disposable/gerant-fixture-cleanup";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function authorizedInput(request: Request, env: Env): Promise<Record<string, unknown> | Response> {
  if (env.FANEVA_ENVIRONMENT !== "staging") return json({ error: "STAGING_ONLY" }, 503);
  const expectedToken = env.FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN;
  const suppliedToken = request.headers.get("authorization")?.replace(/^Bearer\\s+/i, "");
  if (!expectedToken || suppliedToken !== expectedToken) return json({ error: "UNAUTHORIZED" }, 401);
  let input: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "REQUEST_INVALID" }, 400);
    input = parsed as Record<string, unknown>;
  } catch { return json({ error: "REQUEST_INVALID" }, 400); }
  if (input.databaseName !== DATABASE_NAME || input.databaseId !== DATABASE_ID) {
    return json({ error: "DISPOSABLE_TARGET_MISMATCH" }, 409);
  }
  return input;
}

function isResponse(value: Record<string, unknown> | Response): value is Response {
  return value instanceof Response;
}

async function quarantineAdmin(request: Request, env: Env): Promise<Response> {
  const input = await authorizedInput(request, env);
  if (isResponse(input)) return input;
  if (typeof input.principalId !== "string" || !/^usr_[a-f0-9]{32}$/i.test(input.principalId)) {
    return json({ error: "DISPOSABLE_PRINCIPAL_INVALID" }, 409);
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
    eventId, eventType: "ADMIN_TEST_PRINCIPAL_DISABLED", occurredAt: now, outcome: "SUCCESS",
    metadata: { action: "DISABLE_TEST_ADMIN", targetPrincipalId: input.principalId,
      sessionRevocationScope: "ALL_UNREVOKED_SESSIONS" },
  }, { targetPrincipalId: input.principalId, targetPrincipalStatus: "DISABLED",
    targetPrincipalHasNoActiveSessions: true });
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE auth_principals SET status='DISABLED'
      WHERE principal_id=?1 AND role='ADMIN' AND status='ACTIVE'
      AND (SELECT COUNT(*) FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE')=1`).bind(input.principalId),
    env.DB.prepare(`UPDATE auth_sessions SET revoked_at=?1 WHERE principal_id=?2 AND revoked_at IS NULL
      AND EXISTS(SELECT 1 FROM auth_principals WHERE principal_id=?2 AND role='ADMIN' AND status='DISABLED')`).bind(now, input.principalId),
    auditStatement,
    env.DB.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM security_audit_events WHERE event_id=?1)
      THEN 1 ELSE json('FANEVA_AUDIT_EVENT_REQUIRED') END AS audit_assertion`).bind(eventId),
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) return json({ error: "ADMIN_DISABLE_COMPARE_AND_SET_FAILED" }, 409);
  const [event, principal, sessions] = await Promise.all([
    env.DB.prepare("SELECT event_type,outcome FROM security_audit_events WHERE event_id=?1").bind(eventId)
      .first<{ event_type: string; outcome: string }>(),
    env.DB.prepare("SELECT status FROM auth_principals WHERE principal_id=?1 AND role='ADMIN'").bind(input.principalId)
      .first<{ status: string }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM auth_sessions WHERE principal_id=?1 AND revoked_at IS NULL").bind(input.principalId)
      .first<{ count: number }>(),
  ]);
  if (principal?.status !== "DISABLED" || Number(sessions?.count ?? -1) !== 0 ||
      event?.event_type !== "ADMIN_TEST_PRINCIPAL_DISABLED" || event.outcome !== "SUCCESS") {
    return json({ error: "ADMIN_QUARANTINE_POSTCONDITION_FAILED" }, 500);
  }
  return json({ result: "SUCCESS", principalStatus: "DISABLED",
    sessionsRevoked: Number(results[1]?.meta?.changes ?? 0), auditEventPersisted: true });
}

async function gerantFixture(request: Request, env: Env): Promise<Response> {
  const input = await authorizedInput(request, env);
  if (isResponse(input)) return input;
  const username = input.username;
  const password = input.password;
  const deviceId = input.deviceId;
  const publicKeySpkiB64Url = input.publicKeySpkiB64Url;
  if (typeof username !== "string" || !/^rt_gerant_[a-f0-9]{12}$/.test(username) ||
      typeof password !== "string" || password.length < 12 || password.length > 128 ||
      typeof deviceId !== "string" || !/^dev_[a-f0-9]{64}$/.test(deviceId) ||
      typeof publicKeySpkiB64Url !== "string" || !/^[A-Za-z0-9_-]{80,1024}$/.test(publicKeySpkiB64Url)) {
    return json({ error: "GERANT_FIXTURE_INPUT_INVALID" }, 400);
  }
  const publicKeyBytes = Uint8Array.from(atob(publicKeySpkiB64Url.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - publicKeySpkiB64Url.length % 4) % 4)), c => c.charCodeAt(0));
  const fingerprint = [...new Uint8Array(await crypto.subtle.digest("SHA-256", publicKeyBytes))]
    .map(value => value.toString(16).padStart(2, "0")).join("");
  if (deviceId !== "dev_" + fingerprint) return json({ error: "DEVICE_KEY_FINGERPRINT_MISMATCH" }, 409);

  const admins = await env.DB.prepare(
    "SELECT principal_id FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE'",
  ).all<{ principal_id: string }>();
  if (admins.results?.length !== 1) return json({ error: "RECOVERED_ADMIN_PRESERVATION_GATE_FAILED" }, 409);
  const actorPrincipalId = admins.results[0].principal_id;
  const principalId = "usr_" + crypto.randomUUID().replace(/-/g, "");
  const now = Math.floor(Date.now() / 1000);
  const salt = generatePasswordSalt();
  const passwordHash = await derivePasswordVerifier(password, salt, PASSWORD_PBKDF2_ITERATIONS);
  const eventId = "evt_" + crypto.randomUUID().replace(/-/g, "");
  const auditStatement = await prepareSecurityAuditEvent(env, {
    eventId, eventType: "GERANT_TEST_FIXTURE_CREATED", occurredAt: now,
    actorPrincipalId, targetDeviceId: deviceId, outcome: "SUCCESS",
    metadata: { role: "GERANT", storeGrantCount: 1, storeId: "A1", scope: "DISPOSABLE_ROUNDTRIP" },
  }, { actorPrincipalActive: true, targetDeviceStatus: "ACTIVE",
    targetPrincipalId: principalId, targetPrincipalStatus: "ACTIVE", targetPrincipalRole: "GERANT" });
  const results = await env.DB.batch([
    env.DB.prepare(`INSERT INTO auth_principals
      (principal_id,username_normalized,password_hash,status,created_at,created_by_bootstrap_id,role,display_name,password_salt_b64url,password_hash_iterations)
      VALUES(?1,?2,?3,'ACTIVE',?4,NULL,'GERANT','Disposable Roundtrip GERANT',?5,?6)`)
      .bind(principalId, username, passwordHash, now, encodePasswordSalt(salt), PASSWORD_PBKDF2_ITERATIONS),
    env.DB.prepare(`INSERT INTO device_registry
      (device_id,public_key_spki_b64url,key_algorithm,status,key_version,enrolled_at,revoked_at,created_at)
      VALUES(?1,?2,'ECDSA_P256_SHA256','ACTIVE',1,?3,NULL,?3)`).bind(deviceId, publicKeySpkiB64Url, now),
    env.DB.prepare(`INSERT INTO auth_store_grants(principal_id,store_id,granted_at,granted_by_principal_id)
      VALUES(?1,'A1',?2,?3)`).bind(principalId, now, actorPrincipalId),
    auditStatement,
    env.DB.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM security_audit_events WHERE event_id=?1)
      THEN 1 ELSE json('FANEVA_AUDIT_EVENT_REQUIRED') END AS audit_assertion`).bind(eventId),
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1 || (results[1]?.meta?.changes ?? 0) !== 1 ||
      (results[2]?.meta?.changes ?? 0) !== 1) {
    return json({ error: "GERANT_FIXTURE_CREATE_COMPARE_AND_SET_FAILED" }, 409);
  }
  const [principal, grants, event] = await Promise.all([
    env.DB.prepare("SELECT role,status,username_normalized FROM auth_principals WHERE principal_id=?1").bind(principalId)
      .first<{ role: string; status: string; username_normalized: string }>(),
    env.DB.prepare("SELECT store_id FROM auth_store_grants WHERE principal_id=?1").bind(principalId).all<{ store_id: string }>(),
    env.DB.prepare("SELECT event_type,outcome FROM security_audit_events WHERE event_id=?1").bind(eventId)
      .first<{ event_type: string; outcome: string }>(),
  ]);
  if (principal?.role !== "GERANT" || principal.status !== "ACTIVE" || principal.username_normalized !== username ||
      grants.results?.length !== 1 || grants.results[0].store_id !== "A1" ||
      event?.event_type !== "GERANT_TEST_FIXTURE_CREATED" || event.outcome !== "SUCCESS") {
    return json({ error: "GERANT_FIXTURE_POSTCONDITION_FAILED" }, 500);
  }
  return json({ result: "SUCCESS", principal: { principalId, username, role: "GERANT", storeIds: ["A1"] },
    device: { deviceId, status: "ACTIVE" }, auditEventPersisted: true }, 201);
}

async function cleanupGerantFixture(request: Request, env: Env): Promise<Response> {
  const input = await authorizedInput(request, env);
  if (isResponse(input)) return input;
  const principalId = input.principalId;
  const deviceId = input.deviceId;
  if (typeof principalId !== "string" || !/^usr_[a-f0-9]{32}$/i.test(principalId) ||
      typeof deviceId !== "string" || !/^dev_[a-f0-9]{64}$/.test(deviceId)) {
    return json({ error: "GERANT_CLEANUP_INPUT_INVALID" }, 400);
  }
  const fixture = await env.DB.prepare(`SELECT p.username_normalized,p.role,p.status,d.status AS device_status
    FROM auth_principals p JOIN auth_sessions s ON s.principal_id=p.principal_id
    JOIN device_registry d ON d.device_id=s.device_id
    WHERE p.principal_id=?1 AND d.device_id=?2 LIMIT 1`).bind(principalId, deviceId)
    .first<{ username_normalized: string; role: string; status: string; device_status: string }>();
  const principal = await env.DB.prepare("SELECT username_normalized,role,status FROM auth_principals WHERE principal_id=?1")
    .bind(principalId).first<{ username_normalized: string; role: string; status: string }>();
  const device = await env.DB.prepare("SELECT status,revoked_at FROM device_registry WHERE device_id=?1")
    .bind(deviceId).first<{ status: string; revoked_at: number | null }>();
  if (!principal || !principal.username_normalized.match(/^rt_gerant_[a-f0-9]{12}$/) ||
      principal.role !== "GERANT" || !device || (fixture && fixture.username_normalized !== principal.username_normalized)) {
    return json({ error: "GERANT_FIXTURE_NOT_FOUND_OR_SCOPE_MISMATCH" }, 409);
  }
  if (principal.status === "DISABLED" && device.status === "REVOKED") {
    const [sessions, grants] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS count FROM auth_sessions WHERE principal_id=?1 AND revoked_at IS NULL").bind(principalId)
        .first<{ count: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS count FROM auth_store_grants WHERE principal_id=?1").bind(principalId)
        .first<{ count: number }>(),
    ]);
    if (Number(sessions?.count ?? -1) === 0 && Number(grants?.count ?? -1) === 0) {
      return json({ result: "SUCCESS", cleanup: "ALREADY_VERIFIED", principalStatus: "DISABLED", deviceStatus: "REVOKED" });
    }
    return json({ error: "GERANT_CLEANUP_PARTIAL_STATE" }, 409);
  }
  if (principal.status !== "ACTIVE" || device.status !== "ACTIVE" || !fixture) return json({ error: "GERANT_CLEANUP_STATE_INVALID" }, 409);

  const now = Math.floor(Date.now() / 1000);
  const eventId = "evt_" + crypto.randomUUID().replace(/-/g, "");
  const auditStatement = await prepareSecurityAuditEvent(env, {
    eventId, eventType: "GERANT_TEST_FIXTURE_CLEANED", occurredAt: now,
    actorPrincipalId: null, targetDeviceId: deviceId, outcome: "SUCCESS",
    metadata: { targetPrincipalId: principalId, targetPrincipalRole: "GERANT",
      principalStatus: "DISABLED", deviceStatus: "REVOKED", grantsRemoved: 1 },
  }, { targetDeviceStatus: "REVOKED", targetDeviceRevokedAt: now,
    targetPrincipalId: principalId, targetPrincipalStatus: "DISABLED",
    targetPrincipalRole: "GERANT", targetPrincipalHasNoActiveSessions: true });
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE auth_sessions SET revoked_at=?1 WHERE principal_id=?2 AND device_id=?3 AND revoked_at IS NULL`)
      .bind(now, principalId, deviceId),
    env.DB.prepare(`DELETE FROM auth_store_grants WHERE principal_id=?1 AND store_id='A1'`).bind(principalId),
    env.DB.prepare(`UPDATE auth_principals SET status='DISABLED' WHERE principal_id=?1
      AND username_normalized LIKE 'rt_gerant_%' AND role='GERANT' AND status='ACTIVE'`).bind(principalId),
    env.DB.prepare(`UPDATE device_registry SET status='REVOKED',revoked_at=?1
      WHERE device_id=?2 AND status='ACTIVE'`).bind(now, deviceId),
    auditStatement,
    env.DB.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM security_audit_events WHERE event_id=?1)
      THEN 1 ELSE json('FANEVA_AUDIT_EVENT_REQUIRED') END AS audit_assertion`).bind(eventId),
  ]);
  if ((results[2]?.meta?.changes ?? 0) !== 1 || (results[3]?.meta?.changes ?? 0) !== 1) {
    return json({ error: "GERANT_CLEANUP_COMPARE_AND_SET_FAILED" }, 409);
  }
  const [finalPrincipal, finalDevice, sessions, grants, event] = await Promise.all([
    env.DB.prepare("SELECT status FROM auth_principals WHERE principal_id=?1").bind(principalId).first<{ status: string }>(),
    env.DB.prepare("SELECT status,revoked_at FROM device_registry WHERE device_id=?1").bind(deviceId)
      .first<{ status: string; revoked_at: number | null }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM auth_sessions WHERE principal_id=?1 AND revoked_at IS NULL").bind(principalId)
      .first<{ count: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM auth_store_grants WHERE principal_id=?1").bind(principalId)
      .first<{ count: number }>(),
    env.DB.prepare("SELECT event_type,outcome FROM security_audit_events WHERE event_id=?1").bind(eventId)
      .first<{ event_type: string; outcome: string }>(),
  ]);
  if (finalPrincipal?.status !== "DISABLED" || finalDevice?.status !== "REVOKED" ||
      finalDevice.revoked_at !== now || Number(sessions?.count ?? -1) !== 0 ||
      Number(grants?.count ?? -1) !== 0 || event?.event_type !== "GERANT_TEST_FIXTURE_CLEANED" ||
      event.outcome !== "SUCCESS") return json({ error: "GERANT_CLEANUP_POSTCONDITION_FAILED" }, 500);
  return json({ result: "SUCCESS", cleanup: "APPLIED", principalStatus: "DISABLED",
    deviceStatus: "REVOKED", sessionsRevoked: Number(results[0]?.meta?.changes ?? 0),
    grantsRemoved: Number(results[1]?.meta?.changes ?? 0), auditEventPersisted: true });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      if (env.FANEVA_ENVIRONMENT !== "staging") return json({ error: "STAGING_ONLY" }, 503);
      return json({ ok: true, environment: "staging", mode: "disposable-roundtrip-local-preview" });
    }
    if (request.method === "POST" && url.pathname === ADMIN_QUARANTINE_ROUTE) return quarantineAdmin(request, env);
    if (request.method === "POST" && url.pathname === GERANT_FIXTURE_ROUTE) return gerantFixture(request, env);
    if (request.method === "POST" && url.pathname === GERANT_CLEANUP_ROUTE) return cleanupGerantFixture(request, env);
    if (url.pathname.startsWith("/__internal/")) return json({ error: "NOT_FOUND" }, 404);
    return application.fetch(request, env, ctx);
  },
};
