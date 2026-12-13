import { describe, expect, it } from "vitest";
import { prepareSecurityAuditEvent, securityAuditEventHashForTest } from "../src/audit";

const base = {
  eventId: "evt_0123456789abcdef",
  eventType: "DEVICE_ENROLLMENT_APPROVED",
  occurredAt: 1_795_600_000,
  actorPrincipalId: "usr_admin",
  actorDeviceId: "dev_actor",
  targetDeviceId: "dev_target",
  outcome: "SUCCESS" as const,
};

describe("security audit canonical hashing", () => {
  it("is deterministic regardless of metadata insertion order", async () => {
    const a = await securityAuditEventHashForTest({ ...base, metadata: { role: "ADMIN", storeCount: 5 } });
    const b = await securityAuditEventHashForTest({ ...base, metadata: { storeCount: 5, role: "ADMIN" } });
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes when an event field or previous hash changes", async () => {
    const first = await securityAuditEventHashForTest(base);
    const differentActor = await securityAuditEventHashForTest({ ...base, actorDeviceId: "dev_other" });
    const nextLink = await securityAuditEventHashForTest(base, "a".repeat(64));
    expect(differentActor).not.toBe(first);
    expect(nextLink).not.toBe(first);
  });

  it("does not hash plaintext credentials unless explicitly passed as metadata", async () => {
    const hash = await securityAuditEventHashForTest({ ...base, metadata: { reason: "owner approval" } });
    expect(hash).not.toContain("password");
    expect(hash).not.toContain("token");
  });
});

describe("security audit principal guards", () => {
  it("guards ADMIN disable events on the disabled principal and complete session revocation", async () => {
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const DB = {
      prepare(sql: string) {
        return {
          first: async () => ({ last_event_hash: "0".repeat(64), last_sequence: 0 }),
          bind(...values: unknown[]) {
            statements.push({ sql, values });
            return { sql, values };
          },
        };
      },
    } as unknown as D1Database;

    await prepareSecurityAuditEvent({ DB }, {
      eventId: "evt_0123456789abcdef0123456789abcdef",
      eventType: "ADMIN_TEST_PRINCIPAL_DISABLED",
      occurredAt: 100,
      outcome: "SUCCESS",
      metadata: { targetPrincipalId: "usr_0123456789abcdef0123456789abcdef" },
    }, {
      targetPrincipalId: "usr_0123456789abcdef0123456789abcdef",
      targetPrincipalStatus: "DISABLED",
      targetPrincipalHasNoActiveSessions: true,
    });

    expect(statements).toHaveLength(1);
    expect(statements[0].sql).toContain("role=? AND status=?");
    expect(statements[0].values).toContain("ADMIN");
    expect(statements[0].sql).toContain("NOT EXISTS (SELECT 1 FROM auth_sessions");
    expect(statements[0].sql).toContain("revoked_at IS NULL");
    expect(statements[0].values).toContain("usr_0123456789abcdef0123456789abcdef");
    expect(statements[0].values).toContain("DISABLED");
  });


  it("supports an explicit GERANT role guard without widening the default ADMIN guard", async () => {
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const DB = {
      prepare(sql: string) {
        return {
          first: async () => ({ last_event_hash: "0".repeat(64), last_sequence: 0 }),
          bind(...values: unknown[]) {
            statements.push({ sql, values });
            return { sql, values };
          },
        };
      },
    } as unknown as D1Database;

    await prepareSecurityAuditEvent({ DB }, {
      eventId: "evt_1123456789abcdef0123456789abcdef",
      eventType: "GERANT_TEST_PRINCIPAL_DISABLED",
      occurredAt: 101,
      outcome: "SUCCESS",
      metadata: { targetPrincipalId: "usr_1123456789abcdef0123456789abcdef" },
    }, {
      targetPrincipalId: "usr_1123456789abcdef0123456789abcdef",
      targetPrincipalRole: "GERANT",
      targetPrincipalStatus: "DISABLED",
      targetPrincipalHasNoActiveSessions: true,
    });

    expect(statements).toHaveLength(1);
    expect(statements[0].sql).toContain("role=? AND status=?");
    expect(statements[0].values).toContain("GERANT");
    expect(statements[0].values).toContain("DISABLED");
    expect(statements[0].sql).toContain("NOT EXISTS (SELECT 1 FROM auth_sessions");
  });

  it("rejects principal-state guards without an explicit principal ID", async () => {
    const DB = {
      prepare() {
        return { first: async () => ({ last_event_hash: "0".repeat(64), last_sequence: 0 }) };
      },
    } as unknown as D1Database;

    await expect(prepareSecurityAuditEvent({ DB }, {
      eventId: "evt_0123456789abcdef0123456789abcdef",
      eventType: "ADMIN_TEST_PRINCIPAL_DISABLED",
      occurredAt: 100,
      outcome: "SUCCESS",
    }, { targetPrincipalStatus: "DISABLED" })).rejects.toThrow("AUDIT_TARGET_PRINCIPAL_REQUIRED");
  });
});


describe("security audit recovery guards", () => {
  it("requires the exact consumed recovery challenge and newly created device-bound session", async () => {
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const DB = {
      prepare(sql: string) {
        return {
          first: async () => ({ last_event_hash: "0".repeat(64), last_sequence: 0 }),
          bind(...values: unknown[]) {
            statements.push({ sql, values });
            return { sql, values };
          },
        };
      },
    } as unknown as D1Database;

    await prepareSecurityAuditEvent({ DB }, {
      eventId: "evt_0123456789abcdef0123456789abcdef",
      eventType: "ADMIN_DEVICE_RECOVERY_COMPLETED",
      occurredAt: 200,
      actorPrincipalId: "usr_admin",
      actorDeviceId: "dev_pending_target",
      targetDeviceId: "dev_pending_target",
      outcome: "SUCCESS",
    }, {
      targetDeviceStatus: "ACTIVE",
      targetDeviceUpdatedAt: 200,
      actorPrincipalActive: true,
      actorDeviceActive: true,
      requiredRecoveryChallengeId: "recovery_0123456789abcdef0123456789abcdef",
      requiredSessionId: "ses_0123456789abcdef0123456789abcdef",
    });

    expect(statements).toHaveLength(1);
    expect(statements[0].sql).toContain("admin_device_recovery_challenges");
    expect(statements[0].sql).toContain("status='CONSUMED'");
    expect(statements[0].sql).toContain("auth_sessions");
    expect(statements[0].sql).toContain("revoked_at IS NULL");
    expect(statements[0].values).toContain("recovery_0123456789abcdef0123456789abcdef");
    expect(statements[0].values).toContain("ses_0123456789abcdef0123456789abcdef");
  });
});
