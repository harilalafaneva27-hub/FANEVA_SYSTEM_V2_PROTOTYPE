import application from "../src/index";
import { prepareSecurityAuditEvent } from "../src/audit";

interface Env {
  DB: D1Database;
  FANEVA_ENVIRONMENT: string;
  FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN?: string;
}

const DATABASE_NAME = "faneva-v2-disposable-46154399479-1";
const DATABASE_ID = "6ea4e62c-d611-4217-a198-bb88d276b1e9";
const ROUTE = "/__internal/disposable/admin-quarantine";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function quarantineAdmin(request: Request, env: Env): Promise<Response> {
  if (env.FANEVA_ENVIRONMENT !== "staging") return json({ error: "STAGING_ONLY" }, 503);
  const expectedToken = env.FANEVA_DISPOSABLE_ADMIN_QUARANTINE_TOKEN;
  const suppliedToken = request.headers.get("authorization")?.replace(/^Bearer\\s+/i, "");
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

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      if (env.FANEVA_ENVIRONMENT !== "staging") return json({ error: "STAGING_ONLY" }, 503);
      return json({ ok: true, environment: "staging", mode: "disposable-roundtrip-local-preview" });
    }
    if (request.method === "POST" && url.pathname === ROUTE) return quarantineAdmin(request, env);
    if (url.pathname.startsWith("/__internal/")) return json({ error: "NOT_FOUND" }, 404);
    return application.fetch(request, env, ctx);
  },
};
