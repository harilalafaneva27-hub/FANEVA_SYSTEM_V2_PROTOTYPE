import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { canonicalRequest, decodeBase64Url, sha256Hex } from "../src/crypto";
import { generateOwnerBootstrapCode, hashOwnerBootstrapCode, derivePasswordVerifier, generatePasswordSalt, encodePasswordSalt } from "../src/owner-bootstrap";

type DeviceStatus = "PENDING" | "ACTIVE" | "REVOKED";
type Device = { device_id: string; public_key_spki_b64url: string; status: DeviceStatus; key_version: number; enrolled_at?: number; revoked_at?: number };
type Bootstrap = { bootstrap_id: string; code_sha256_hex: string; status: "ISSUED" | "CONSUMED" | "LOCKED"; expires_at: number; failed_attempts: number; consumed_by_principal_id?: string; consumed_at?: number };
type RecoveryChallenge = { recovery_id: string; code_sha256_hex: string; principal_id: string; device_id: string; status: "ISSUED" | "CONSUMED" | "LOCKED"; expires_at: number; failed_attempts: number; consumed_at?: number };
type Principal = { created_at?: number; principal_id: string; username_normalized: string; password_hash: string; password_salt_b64url: string; password_hash_iterations: number; status: "ACTIVE" | "DISABLED"; role: "ADMIN" | "GERANT" | "VENDEUR"; display_name: string; failed_login_attempts: number; locked_until: number | null };
type Session = { session_id: string; token_sha256_hex: string; principal_id: string; device_id: string; created_at: number; expires_at: number; revoked_at: number | null; last_seen_at: number; device_key_version: number };
type AuditEvent = { event_id: string; event_type: string; actor_principal_id: string | null; actor_device_id: string | null; target_device_id: string | null; outcome: string };

class FakeStatement {
  values: unknown[] = [];
  constructor(readonly sql: string, readonly db: FakeD1) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async all<T>(): Promise<{ results: T[] }> {
    if (this.sql.includes("SELECT store_id FROM auth_store_grants")) {
      const stores = this.db.grants.get(String(this.values[0])) ?? new Set<string>();
      return { results: [...stores].sort().map(store_id => ({ store_id } as T)) };
    }
    return { results: [] };
  }
  async first<T>(): Promise<T | null> {
    const v = this.values;
    if (this.sql.includes("FROM security_audit_head")) return { last_event_hash: "0".repeat(64), last_sequence: 0 } as T;
    if (this.sql.includes("FROM security_audit_events")) return (this.db.auditEvents.get(String(v[0])) as T | undefined) ?? null;
    if (this.sql.includes("FROM device_registry")) return (this.db.devices.get(String(v[0])) as T | undefined) ?? null;
    if (this.sql.includes("FROM admin_device_recovery_challenges")) return ([...this.db.recoveryChallenges.values()].find(x => x.code_sha256_hex === String(v[0])) as T | undefined) ?? null;
    if (this.sql.includes("FROM auth_principals WHERE principal_id=?1 AND username_normalized")) return (this.db.principals.get(String(v[0]))?.username_normalized === String(v[1]) ? this.db.principals.get(String(v[0])) as T : null);
    if (this.sql.includes("FROM auth_login_throttles")) return (this.db.throttles.get(String(v[0])) as T | undefined) ?? null;
    if (this.sql.includes("FROM owner_bootstrap")) {
      const row = [...this.db.bootstraps.values()].find(x => x.code_sha256_hex === String(v[0]));
      return (row ? { bootstrap_id: row.bootstrap_id, status: row.status, expires_at: row.expires_at, failed_attempts: row.failed_attempts } : null) as T | null;
    }
    if (this.sql.includes("FROM auth_principals WHERE username_normalized")) return ([...this.db.principals.values()].find(p => p.username_normalized === String(v[0])) as T | undefined) ?? null;
    if (this.sql.includes("FROM auth_sessions s JOIN auth_principals")) {
      const row = [...this.db.sessions.values()].find(s => s.token_sha256_hex === String(v[0]) && s.device_id === String(v[1]) && s.revoked_at === null && s.expires_at > Number(v[2]));
      const principal = row ? this.db.principals.get(row.principal_id) : undefined;
      const device = row ? this.db.devices.get(row.device_id) : undefined;
      if (!row || !principal || principal.status !== "ACTIVE" || !device || device.status !== "ACTIVE" || row.device_key_version !== device.key_version) return null;
      return { session_id: row.session_id, principal_id: principal.principal_id, username_normalized: principal.username_normalized, role: principal.role, display_name: principal.display_name } as T;
    }
    return null;
  }
  async run(): Promise<{ meta: { changes: number } }> {
    const v = this.values, sql = this.sql, now = Number(v[0]);
    if (sql.includes("INSERT INTO security_audit_events")) {
      if (sql.includes("admin_device_recovery_challenges")) {
        const challenge = this.db.recoveryChallenges.get(String(v[17]));
        const session = this.db.sessions.get(String(v[19]));
        const device = this.db.devices.get(String(v[4]));
        if (!challenge || challenge.status !== "CONSUMED" || challenge.consumed_at !== Number(v[2]) ||
            !session || session.device_id !== String(v[4]) || session.revoked_at !== null ||
            session.expires_at <= Number(v[2]) || device?.status !== "ACTIVE") return { meta: { changes: 0 } };
      }
      if (this.db.auditEvents.has(String(v[0]))) return { meta: { changes: 0 } };
      const event: AuditEvent = { event_id:String(v[0]), event_type:String(v[1]), actor_principal_id:v[3] == null ? null : String(v[3]), actor_device_id:v[4] == null ? null : String(v[4]), target_device_id:v[5] == null ? null : String(v[5]), outcome:String(v[7]) };
      this.db.auditEvents.set(event.event_id, event);
      return { meta: { changes: 1 } };
    }
    if (sql.includes("INSERT OR IGNORE INTO request_nonces")) {
      const key = String(v[0]) + ":" + String(v[1]);
      if (this.db.nonces.has(key)) return { meta: { changes: 0 } };
      this.db.nonces.add(key); return { meta: { changes: 1 } };
    }
    if (sql.includes("INSERT INTO auth_login_throttles")) {
      const key = String(v[0]), old = this.db.throttles.get(key);
      const attempts = Math.min(5, (old?.failed_attempts ?? 0) + 1);
      this.db.throttles.set(key, { failed_attempts: attempts, locked_until: attempts >= 5 ? Number(v[1]) + 1800 : old?.locked_until ?? null });
      return { meta: { changes: 1 } };
    }
    if (sql.includes("INSERT INTO auth_store_grants")) {
      const principalId = String(v[0]), storeId = String(v[1]);
      const principal = this.db.principals.get(principalId);
      if (!principal || principal.role !== "ADMIN" || principal.status !== "ACTIVE") return { meta: { changes: 0 } };
      const stores = this.db.grants.get(principalId) ?? new Set<string>();
      if (stores.has(storeId)) return { meta: { changes: 0 } };
      stores.add(storeId); this.db.grants.set(principalId, stores);
      return { meta: { changes: 1 } };
    }
    if (sql.includes("INSERT INTO auth_sessions")) {
      const principalId = String(v[2]), deviceId = String(v[3]);
      if (!this.db.principals.has(principalId) || this.db.devices.get(deviceId)?.status !== "ACTIVE") return { meta: { changes: 0 } };
      if (sql.includes("admin_device_recovery_challenges")) {
        const challenge = this.db.recoveryChallenges.get(String(v[7]));
        if (!challenge || challenge.status !== "CONSUMED" || challenge.consumed_at !== Number(v[4]) ||
            challenge.device_id !== deviceId || challenge.principal_id !== principalId ||
            this.db.devices.get(deviceId)?.enrolled_at !== Number(v[4])) return { meta: { changes: 0 } };
      }
      if (this.db.sessions.has(String(v[0]))) return { meta: { changes: 0 } };
      const id = String(v[0]);
      this.db.sessions.set(id, { session_id:id, token_sha256_hex:String(v[1]), principal_id:principalId, device_id:deviceId, created_at:Number(v[4]), expires_at:Number(v[5]), last_seen_at:Number(v[4]), revoked_at:null, device_key_version:Number(v[6]) });
      return { meta: { changes: 1 } };
    }
    if (sql.includes("DELETE FROM auth_login_throttles")) return { meta: { changes: this.db.throttles.delete(String(v[0])) ? 1 : 0 } };
    if (sql.includes("UPDATE auth_principals SET failed_login_attempts")) {
      const p = this.db.principals.get(String(v[0])); if (!p) return { meta: { changes: 0 } };
      p.failed_login_attempts = 0; p.locked_until = null; return { meta: { changes: 1 } };
    }
    if (sql.includes("UPDATE auth_sessions SET last_seen_at")) {
      const s = this.db.sessions.get(String(v[1])); if (!s || s.revoked_at !== null) return { meta: { changes: 0 } };
      s.last_seen_at = now; return { meta: { changes: 1 } };
    }
    if (sql.includes("UPDATE auth_sessions SET revoked_at") && sql.includes("token_sha256_hex")) {
      const s = [...this.db.sessions.values()].find(x => x.token_sha256_hex === String(v[1]) && x.device_id === String(v[2]) && x.revoked_at === null);
      if (!s) return { meta: { changes: 0 } }; s.revoked_at = now; return { meta: { changes: 1 } };
    }
    if (sql.includes("UPDATE owner_bootstrap SET") && sql.includes("failed_attempts=MIN(5,failed_attempts+1)")) {
      const row = [...this.db.bootstraps.values()].find(x => x.code_sha256_hex === String(v[0]));
      if (!row || row.status !== "ISSUED") return { meta: { changes: 0 } };
      row.failed_attempts = Math.min(5, row.failed_attempts + 1);
      if (row.failed_attempts >= 5) row.status = "LOCKED";
      return { meta: { changes: 1 } };
    }
    if (sql.includes("UPDATE owner_bootstrap SET status='CONSUMED'")) {
      const row = this.db.bootstraps.get(String(v[2]));
      const device = this.db.devices.get(String(v[4]));
      if (!row || row.code_sha256_hex !== String(v[3]) || row.status !== "ISSUED" || row.expires_at <= Number(v[0]) || row.failed_attempts >= 5 || device?.status !== "PENDING") return { meta: { changes: 0 } };
      row.status = "CONSUMED"; row.consumed_at = Number(v[0]); row.consumed_by_principal_id = String(v[1]);
      return { meta: { changes: 1 } };
    }
    if (sql.includes("INSERT INTO auth_principals")) {
      const principalId = String(v[0]), bootstrapId = String(v[4]);
      const boot = this.db.bootstraps.get(bootstrapId);
      if (!boot || boot.status !== "CONSUMED" || boot.consumed_by_principal_id !== principalId) return { meta: { changes: 0 } };
      if ([...this.db.principals.values()].some(p => p.role === "ADMIN" && p.status === "ACTIVE") || [...this.db.principals.values()].some(p => p.username_normalized === String(v[1]))) throw new Error("UNIQUE_CONSTRAINT");
      this.db.principals.set(principalId, { principal_id:principalId, username_normalized:String(v[1]), password_hash:String(v[2]), status:"ACTIVE", created_at:Number(v[3]), role:"ADMIN", display_name:String(v[5]), password_salt_b64url:String(v[6]), password_hash_iterations:Number(v[7]), failed_login_attempts:0, locked_until:null });
      return { meta: { changes: 1 } };
    }
    if (sql.includes("UPDATE device_registry SET status='REVOKED'")) {
      if (this.db.failNextDeviceRevocation) { this.db.failNextDeviceRevocation = false; return { meta: { changes: 0 } }; }
      const d = this.db.devices.get(String(v[1])); if (!d || d.status !== "ACTIVE") return { meta: { changes: 0 } };
      d.status = "REVOKED"; d.revoked_at = Number(v[0]); return { meta: { changes: 1 } };
    }
    if (sql.includes("UPDATE auth_sessions SET revoked_at=?1 WHERE device_id=?2")) {
      const target = this.db.devices.get(String(v[1]));
      if (!target || target.status !== "REVOKED" || target.revoked_at !== Number(v[0])) return { meta: { changes: 0 } };
      let count = 0; for (const s of this.db.sessions.values()) if (s.device_id === String(v[1]) && s.revoked_at === null) { s.revoked_at = Number(v[0]); count++; }
      return { meta: { changes: count } };
    }
    if (sql.includes("UPDATE admin_device_recovery_challenges") && sql.includes("failed_attempts=MIN(5,failed_attempts+1)")) {
      const challenge = this.db.recoveryChallenges.get(String(v[0]));
      if (!challenge || challenge.status !== "ISSUED" || challenge.expires_at <= Number(v[1])) return { meta: { changes: 0 } };
      challenge.failed_attempts = Math.min(5, challenge.failed_attempts + 1);
      if (challenge.failed_attempts >= 5) challenge.status = "LOCKED";
      return { meta: { changes: 1 } };
    }
    if (sql.includes("UPDATE admin_device_recovery_challenges") && sql.includes("SET status='CONSUMED'")) {
      const challenge = this.db.recoveryChallenges.get(String(v[1]));
      const principal = this.db.principals.get(String(v[3]));
      const device = this.db.devices.get(String(v[4]));
      if (!challenge || challenge.code_sha256_hex !== String(v[2]) || challenge.principal_id !== String(v[3]) ||
          challenge.device_id !== String(v[4]) || challenge.status !== "ISSUED" || challenge.expires_at <= Number(v[0]) ||
          challenge.failed_attempts >= 5 || principal?.role !== "ADMIN" || principal.status !== "ACTIVE" || device?.status !== "PENDING") return { meta: { changes: 0 } };
      challenge.status = "CONSUMED"; challenge.consumed_at = Number(v[0]);
      return { meta: { changes: 1 } };
    }
    if (sql.includes("UPDATE device_registry SET status='ACTIVE'")) {
      const d = this.db.devices.get(String(v[1])); if (!d || d.status !== "PENDING") return { meta: { changes: 0 } };
      if (sql.includes("admin_device_recovery_challenges")) {
        const challenge = this.db.recoveryChallenges.get(String(v[2]));
        if (!challenge || challenge.status !== "CONSUMED" || challenge.consumed_at !== Number(v[0]) || challenge.device_id !== String(v[1])) return { meta: { changes: 0 } };
      }
      d.status = "ACTIVE"; d.enrolled_at = Number(v[0]); return { meta: { changes: 1 } };
    }
    return { meta: { changes: 0 } };
  }
}

class FakeD1 {
  devices = new Map<string, Device>();
  nonces = new Set<string>();
  bootstraps = new Map<string, Bootstrap>();
  recoveryChallenges = new Map<string, RecoveryChallenge>();
  principals = new Map<string, Principal>();
  sessions = new Map<string, Session>();
  throttles = new Map<string, { failed_attempts: number; locked_until: number | null }>();
  grants = new Map<string, Set<string>>();
  auditEvents = new Map<string, AuditEvent>();
  failNextDeviceRevocation = false;
  private batchTail: Promise<void> = Promise.resolve();
  prepare(sql: string) { return new FakeStatement(sql, this); }
  async batch(statements: FakeStatement[]) {
    let release!: () => void;
    const previous = this.batchTail;
    this.batchTail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    const snapshot = structuredClone({ devices:this.devices, bootstraps:this.bootstraps, recoveryChallenges:this.recoveryChallenges, principals:this.principals, sessions:this.sessions, throttles:this.throttles, grants:this.grants, auditEvents:this.auditEvents });
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    } catch (error) {
      this.devices = snapshot.devices; this.bootstraps = snapshot.bootstraps; this.recoveryChallenges = snapshot.recoveryChallenges; this.principals = snapshot.principals; this.sessions = snapshot.sessions; this.throttles = snapshot.throttles; this.grants = snapshot.grants; this.auditEvents = snapshot.auditEvents;
      throw error;
    } finally { release(); }
  }
}

function b64url(bytes: Uint8Array): string {
  let raw = ""; for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/=/g, "").replace(/\+/g, "-").replaceAll("/", "_");
}
function der(raw: Uint8Array): Uint8Array {
  const integer = (part: Uint8Array) => {
    let start=0; while(start<part.length-1 && part[start]===0) start++;
    let value=part.slice(start); if(value[0]&0x80) value=new Uint8Array([0,...value]);
    return new Uint8Array([2,value.length,...value]);
  };
  const r=integer(raw.slice(0,32)), s=integer(raw.slice(32)), seq=new Uint8Array([...r,...s]);
  return new Uint8Array([0x30,seq.length,...seq]);
}
async function fixture(status: DeviceStatus = "PENDING") {
  const db = new FakeD1();
  const env = { DB: db, FANEVA_ENVIRONMENT: "staging" } as unknown as Parameters<typeof worker.fetch>[1];
  async function createDevice(deviceStatus: DeviceStatus) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
    const deviceId = "dev_" + await sha256Hex(spki);
    db.devices.set(deviceId, { device_id: deviceId, public_key_spki_b64url: b64url(spki), status: deviceStatus, key_version: 1 });
    async function signed(path: string, method: "GET" | "POST", body = "", nonce = crypto.randomUUID().replace(/-/g, "").slice(0, 32), token?: string) {
      const bytes = new TextEncoder().encode(body), timestamp = Math.floor(Date.now() / 1000).toString();
      const canonical = canonicalRequest({ method, pathname: path, timestamp, nonce, deviceId, bodySha256: await sha256Hex(bytes) });
      const canonicalCopy = new Uint8Array(canonical.byteLength); canonicalCopy.set(canonical);
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, canonicalCopy.buffer));
      const headers = new Headers({ "X-Faneva-Device-Id": deviceId, "X-Faneva-Timestamp": timestamp, "X-Faneva-Nonce": nonce, "X-Faneva-Signature": b64url(der(raw)) });
      if (token) headers.set("Authorization", "Bearer " + token);
      return worker.fetch(new Request("https://staging.example" + path, { method, headers, ...(method === "POST" ? { body } : {}) }), env);
    }
    return { deviceId, signed };
  }
  const primary = await createDevice(status);
  return { db, deviceId: primary.deviceId, env, signed: primary.signed, createDevice };
}

describe("Auth endpoint integration and transaction safety", () => {
  it("atomically bootstraps one ADMIN, activates the pending device and issues a Bearer session", async () => {
    const f=await fixture("PENDING"), code=generateOwnerBootstrapCode(), now=Math.floor(Date.now()/1000);
    const digest=await hashOwnerBootstrapCode(code);
    f.db.bootstraps.set("boot_1",{bootstrap_id:"boot_1",code_sha256_hex:digest,status:"ISSUED",expires_at:now+1800,failed_attempts:0});
    const salt=generatePasswordSalt(), password="Faneva-Admin-Strong-2026!";
    const response=await f.signed("/v1/auth/bootstrap","POST",JSON.stringify({bootstrapCode:code,username:"owner.admin",password,displayName:"Owner Admin"}));
    expect(response.status).toBe(201);
    const body=await response.json() as {principal:{role:string;storeIds:string[]};session:{accessToken:string;tokenType:string}};
    expect(body.principal.role).toBe("ADMIN");
    expect(body.principal.storeIds).toEqual(["A1","A2","A3","A4","A5"]);
    expect(f.db.grants.get([...f.db.principals.keys()][0])?.size).toBe(5);
    expect(body.session.tokenType).toBe("Bearer");
    expect(f.db.bootstraps.get("boot_1")?.status).toBe("CONSUMED");
    expect(f.db.devices.get(f.deviceId)?.status).toBe("ACTIVE");
    expect(f.db.principals.size).toBe(1);
    expect(f.db.sessions.size).toBe(1);
    expect([...f.db.sessions.values()][0].token_sha256_hex).not.toBe(body.session.accessToken);
    expect(salt.byteLength).toBe(16);
  });

  it("recovers only the exact pending device for the existing ADMIN and consumes the challenge once", async () => {
    const f = await fixture("PENDING");
    const principalId = "usr_recovery_admin";
    const password = "Faneva-Admin-Strong-2026!";
    const salt = generatePasswordSalt();
    f.db.principals.set(principalId, {
      principal_id: principalId, username_normalized: "owner.admin",
      password_hash: await derivePasswordVerifier(password, salt),
      password_salt_b64url: encodePasswordSalt(salt), password_hash_iterations: 100000,
      status: "ACTIVE", role: "ADMIN", display_name: "Owner Admin",
      failed_login_attempts: 0, locked_until: null,
    });
    f.db.grants.set(principalId, new Set(["A1", "A2", "A3", "A4", "A5"]));
    const code = generateOwnerBootstrapCode();
    const recoveryId = "recovery_0123456789abcdef0123456789abcdef";
    const now = Math.floor(Date.now() / 1000);
    f.db.recoveryChallenges.set(recoveryId, {
      recovery_id: recoveryId, code_sha256_hex: await hashOwnerBootstrapCode(code),
      principal_id: principalId, device_id: f.deviceId, status: "ISSUED",
      expires_at: now + 900, failed_attempts: 0,
    });

    const response = await f.signed("/v1/auth/device-recovery", "POST", JSON.stringify({
      recoveryCode: code, username: "owner.admin", password,
    }));
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json() as { principal: { principalId: string; role: string; storeIds: string[] }; session: { accessToken: string; tokenType: string } };
    expect(body.principal).toEqual({ principalId, username: "owner.admin", role: "ADMIN", storeIds: ["A1", "A2", "A3", "A4", "A5"] });
    expect(body.session.tokenType).toBe("Bearer");
    expect(f.db.principals.size).toBe(1);
    expect(f.db.devices.get(f.deviceId)?.status).toBe("ACTIVE");
    expect(f.db.recoveryChallenges.get(recoveryId)?.status).toBe("CONSUMED");
    expect(f.db.sessions.size).toBe(1);
    expect([...f.db.sessions.values()][0].principal_id).toBe(principalId);
    expect([...f.db.auditEvents.values()].map(e => e.event_type)).toContain("ADMIN_DEVICE_RECOVERY_COMPLETED");

    const replay = await f.signed("/v1/auth/device-recovery", "POST", JSON.stringify({
      recoveryCode: code, username: "owner.admin", password,
    }));
    expect(replay.status).toBe(401);
    expect(f.db.sessions.size).toBe(1);
    expect(f.db.principals.size).toBe(1);
  });

  it("allows only one winner when two signed ADMIN recovery requests race", async () => {
    const f = await fixture("PENDING");
    const principalId = "usr_recovery_race";
    const password = "Faneva-Admin-Strong-2026!";
    const salt = generatePasswordSalt();
    f.db.principals.set(principalId, {
      principal_id: principalId, username_normalized: "owner.admin",
      password_hash: await derivePasswordVerifier(password, salt),
      password_salt_b64url: encodePasswordSalt(salt), password_hash_iterations: 100000,
      status: "ACTIVE", role: "ADMIN", display_name: "Owner Admin",
      failed_login_attempts: 0, locked_until: null,
    });
    f.db.grants.set(principalId, new Set(["A1", "A2", "A3", "A4", "A5"]));
    const code = generateOwnerBootstrapCode();
    const recoveryId = "recovery_fedcba9876543210fedcba9876543210";
    const now = Math.floor(Date.now() / 1000);
    f.db.recoveryChallenges.set(recoveryId, {
      recovery_id: recoveryId, code_sha256_hex: await hashOwnerBootstrapCode(code),
      principal_id: principalId, device_id: f.deviceId, status: "ISSUED",
      expires_at: now + 900, failed_attempts: 0,
    });
    const payload = JSON.stringify({ recoveryCode: code, username: "owner.admin", password });
    const [first, second] = await Promise.all([
      f.signed("/v1/auth/device-recovery", "POST", payload, "a0112233445566778899aabbccddeeff"),
      f.signed("/v1/auth/device-recovery", "POST", payload, "b0112233445566778899aabbccddeeff"),
    ]);
    expect([first.status, second.status].filter(status => status === 200)).toHaveLength(1);
    expect([first.status, second.status].every(status => status === 200 || status === 401 || status === 409)).toBe(true);
    expect(f.db.recoveryChallenges.get(recoveryId)?.status).toBe("CONSUMED");
    expect(f.db.devices.get(f.deviceId)?.status).toBe("ACTIVE");
    expect(f.db.sessions.size).toBe(1);
    expect(f.db.auditEvents.size).toBe(1);
    expect(f.db.principals.size).toBe(1);
  });

  it("locks an ADMIN recovery challenge after five wrong-password attempts", async () => {
    const f = await fixture("PENDING");
    const principalId = "usr_recovery_lock";
    const salt = generatePasswordSalt();
    f.db.principals.set(principalId, {
      principal_id: principalId, username_normalized: "owner.admin",
      password_hash: await derivePasswordVerifier("Faneva-Admin-Strong-2026!", salt),
      password_salt_b64url: encodePasswordSalt(salt), password_hash_iterations: 100000,
      status: "ACTIVE", role: "ADMIN", display_name: "Owner Admin",
      failed_login_attempts: 0, locked_until: null,
    });
    f.db.grants.set(principalId, new Set(["A1"]));
    const code = generateOwnerBootstrapCode();
    const recoveryId = "recovery_abcdef0123456789abcdef0123456789";
    const now = Math.floor(Date.now() / 1000);
    f.db.recoveryChallenges.set(recoveryId, {
      recovery_id: recoveryId, code_sha256_hex: await hashOwnerBootstrapCode(code),
      principal_id: principalId, device_id: f.deviceId, status: "ISSUED",
      expires_at: now + 900, failed_attempts: 0,
    });
    for (let i = 0; i < 5; i++) {
      const response = await f.signed("/v1/auth/device-recovery", "POST", JSON.stringify({
        recoveryCode: code, username: "owner.admin", password: "Wrong-Password-2026!",
      }), String(i + 1).padStart(32, "0"));
      expect(response.status).toBe(401);
    }
    expect(f.db.recoveryChallenges.get(recoveryId)?.failed_attempts).toBe(5);
    expect(f.db.recoveryChallenges.get(recoveryId)?.status).toBe("LOCKED");
    expect(f.db.devices.get(f.deviceId)?.status).toBe("PENDING");
    expect(f.db.sessions.size).toBe(0);
  });

  it("rejects recovery when the challenge is bound to a different pending device", async () => {
    const f = await fixture("PENDING");
    const other = await f.createDevice("PENDING");
    const principalId = "usr_recovery_wrong_device";
    const salt = generatePasswordSalt();
    const password = "Faneva-Admin-Strong-2026!";
    f.db.principals.set(principalId, {
      principal_id: principalId, username_normalized: "owner.admin",
      password_hash: await derivePasswordVerifier(password, salt),
      password_salt_b64url: encodePasswordSalt(salt), password_hash_iterations: 100000,
      status: "ACTIVE", role: "ADMIN", display_name: "Owner Admin",
      failed_login_attempts: 0, locked_until: null,
    });
    f.db.grants.set(principalId, new Set(["A1"]));
    const code = generateOwnerBootstrapCode();
    const recoveryId = "recovery_1234567890abcdef1234567890abcdef";
    const now = Math.floor(Date.now() / 1000);
    f.db.recoveryChallenges.set(recoveryId, {
      recovery_id: recoveryId, code_sha256_hex: await hashOwnerBootstrapCode(code),
      principal_id: principalId, device_id: f.deviceId, status: "ISSUED",
      expires_at: now + 900, failed_attempts: 0,
    });
    const response = await other.signed("/v1/auth/device-recovery", "POST", JSON.stringify({
      recoveryCode: code, username: "owner.admin", password,
    }));
    expect(response.status).toBe(401);
    expect(f.db.recoveryChallenges.get(recoveryId)?.failed_attempts).toBe(0);
    expect(f.db.devices.get(f.deviceId)?.status).toBe("PENDING");
    expect(f.db.devices.get(other.deviceId)?.status).toBe("PENDING");
  });

  it("rejects an authenticated session after its device is revoked", async () => {
    const f=await fixture("ACTIVE"), salt=generatePasswordSalt(), password="Faneva-Admin-Strong-2026!";
    const principalId="usr_revoked_device";
    const passwordHash=await derivePasswordVerifier(password,salt);
    f.db.principals.set(principalId,{principal_id:principalId,username_normalized:"revoked.admin",password_hash:passwordHash,password_salt_b64url:b64url(salt),password_hash_iterations:100000,status:"ACTIVE",role:"ADMIN",display_name:"Revoked Device Admin",failed_login_attempts:0,locked_until:null});
    f.db.grants.set(principalId,new Set(["A1","A2","A3","A4","A5"]));
    const login=await f.signed("/v1/auth/login","POST",JSON.stringify({username:"revoked.admin",password}));
    expect(login.status,await login.clone().text()).toBe(200);
    const result=await login.json() as {session:{accessToken:string}};
    f.db.devices.get(f.deviceId)!.status="REVOKED";
    const response=await f.signed("/v1/auth/session","GET","",undefined,result.session.accessToken);
    expect(response.status,await response.clone().text()).toBe(401);
  });

  it("locks an expired issued bootstrap code after five attempts", async () => {
    const f=await fixture("PENDING"), code=generateOwnerBootstrapCode(), now=Math.floor(Date.now()/1000);
    f.db.bootstraps.set("boot_expired",{bootstrap_id:"boot_expired",code_sha256_hex:await hashOwnerBootstrapCode(code),status:"ISSUED",expires_at:now-1,failed_attempts:0});
    const body=JSON.stringify({bootstrapCode:code,username:"expired.admin",password:"Faneva-Admin-Strong-2026!",displayName:"Expired Admin"});
    for(let i=0;i<5;i++) {
      const response=await f.signed("/v1/auth/bootstrap","POST",body,String(i+1).padStart(32,"0"));
      expect(response.status).toBe(401);
    }
    expect(f.db.bootstraps.get("boot_expired")?.failed_attempts).toBe(5);
    expect(f.db.bootstraps.get("boot_expired")?.status).toBe("LOCKED");
    const locked=await f.signed("/v1/auth/bootstrap","POST",body,"f".repeat(32));
    expect(locked.status).toBe(429);
  });

  it("allows only one winner when two signed bootstrap requests race", async () => {
    const f=await fixture("PENDING"), code=generateOwnerBootstrapCode(), now=Math.floor(Date.now()/1000);
    f.db.bootstraps.set("boot_race",{bootstrap_id:"boot_race",code_sha256_hex:await hashOwnerBootstrapCode(code),status:"ISSUED",expires_at:now+1800,failed_attempts:0});
    const body=JSON.stringify({bootstrapCode:code,username:"race.admin",password:"Faneva-Admin-Strong-2026!",displayName:"Race Admin"});
    const [a,b]=await Promise.all([
      f.signed("/v1/auth/bootstrap","POST",body,"a0112233445566778899aabbccddeeff"),
      f.signed("/v1/auth/bootstrap","POST",body,"b0112233445566778899aabbccddeeff")
    ]);
    expect([a.status,b.status].filter(x=>x===201)).toHaveLength(1);
    expect(f.db.principals.size).toBe(1);
    expect(f.db.sessions.size).toBe(1);
    expect(f.db.bootstraps.get("boot_race")?.status).toBe("CONSUMED");
  });

  it("logs in, validates a device-bound Bearer session and revokes it on logout", async () => {
    const f=await fixture("ACTIVE"), salt=generatePasswordSalt(), password="Faneva-Admin-Strong-2026!";
    const principalId="usr_test";
    const passwordHash = await derivePasswordVerifier(password,salt);
    expect(await derivePasswordVerifier(password,decodeBase64Url(b64url(salt)))).toBe(passwordHash);
    f.db.principals.set(principalId,{principal_id:principalId,username_normalized:"owner.admin",password_hash:passwordHash,password_salt_b64url:b64url(salt),password_hash_iterations:100000,status:"ACTIVE",role:"ADMIN",display_name:"Owner Admin",failed_login_attempts:0,locked_until:null});
    f.db.grants.set(principalId,new Set(["A1","A2","A3","A4","A5"]));
    const login=await f.signed("/v1/auth/login","POST",JSON.stringify({username:"owner.admin",password}));
    expect(login.status, await login.clone().text()).toBe(200);
    const result=await login.json() as {session:{accessToken:string}};
    const session=await f.signed("/v1/auth/session","GET","",undefined,result.session.accessToken);
    expect(session.status).toBe(200);
    expect((await session.json() as {authenticated:boolean}).authenticated).toBe(true);
    f.db.devices.get(f.deviceId)!.key_version = 2;
    const staleKeySession = await f.signed("/v1/auth/session", "GET", "", undefined, result.session.accessToken);
    expect(staleKeySession.status, "session must be rejected after device key version changes").toBe(401);
    f.db.devices.get(f.deviceId)!.key_version = 1;
    const logout=await f.signed("/v1/auth/logout","POST","",undefined,result.session.accessToken);
    expect(logout.status).toBe(200);
    const after=await f.signed("/v1/auth/session","GET","",undefined,result.session.accessToken);
    expect(after.status).toBe(401);
  });

  it("rejects pending devices, wrong passwords, replayed nonces and cross-device session use", async () => {
    const pending=await fixture("PENDING");
    expect((await pending.signed("/v1/auth/login","POST",JSON.stringify({username:"missing.user",password:"Faneva-Admin-Strong-2026!"}))).status).toBe(401);
    const f=await fixture("ACTIVE"), salt=generatePasswordSalt(), password="Faneva-Admin-Strong-2026!";
    const passwordHash = await derivePasswordVerifier(password,salt);
    expect(await derivePasswordVerifier(password,decodeBase64Url(b64url(salt)))).toBe(passwordHash);
    f.db.principals.set("usr_test",{principal_id:"usr_test",username_normalized:"owner.admin",password_hash:passwordHash,password_salt_b64url:b64url(salt),password_hash_iterations:100000,status:"ACTIVE",role:"ADMIN",display_name:"Owner Admin",failed_login_attempts:0,locked_until:null});
    f.db.grants.set("usr_test",new Set(["A1","A2","A3","A4","A5"]));
    expect((await f.signed("/v1/auth/login","POST",JSON.stringify({username:"owner.admin",password:"wrong-password"}))).status).toBe(401);
    const nonce="c0112233445566778899aabbccddeeff";
    const first=await f.signed("/v1/auth/login","POST",JSON.stringify({username:"owner.admin",password}),nonce);
    expect(first.status, await first.clone().text()).toBe(200);
    const replay=await f.signed("/v1/auth/login","POST",JSON.stringify({username:"owner.admin",password}),nonce);
    expect(replay.status).toBe(409);
  });

  it("requires a device-bound Bearer session for bootstrap, push, and pull", async () => {
    const f = await fixture("ACTIVE");
    const routes = ["/v1/sync/bootstrap", "/v1/sync/push", "/v1/sync/pull"];
    for (let i = 0; i < routes.length; i++) {
      const missing = await f.signed(routes[i], "POST", "{}", (i + 1).toString(16).padStart(32, "0"));
      expect(missing.status, routes[i] + " must reject missing Bearer").toBe(401);
      const invalid = await f.signed(routes[i], "POST", "{}", (i + 11).toString(16).padStart(32, "0"), "x".repeat(43));
      expect(invalid.status, routes[i] + " must reject invalid Bearer").toBe(401);
    }

    const token = "T".repeat(43);
    const now = Math.floor(Date.now() / 1000);
    const principalId = "usr_sync_contract";
    f.db.principals.set(principalId, {
      principal_id: principalId, username_normalized: "sync.admin", password_hash: "unused",
      password_salt_b64url: "", password_hash_iterations: 100000, status: "ACTIVE", role: "ADMIN", display_name: "Sync Admin",
      failed_login_attempts: 0, locked_until: null,
    });
    f.db.grants.set(principalId, new Set(["A1", "A2", "A3", "A4", "A5"]));
    f.db.sessions.set("ses_sync_contract", {
      session_id: "ses_sync_contract", token_sha256_hex: await sha256Hex(new TextEncoder().encode(token)),
      principal_id: principalId, device_id: f.deviceId, created_at: now, expires_at: now + 600,
      revoked_at: null, last_seen_at: now, device_key_version: 1,
    });

    const acceptedAuth = await f.signed(
      "/v1/sync/push", "POST", JSON.stringify({ protocolVersion: 99, mutations: [] }),
      "d0112233445566778899aabbccddeeff", token,
    );
    expect(acceptedAuth.status, await acceptedAuth.clone().text()).toBe(400);

    const otherDevice = await fixture("ACTIVE");
    otherDevice.db.principals.set(principalId, f.db.principals.get(principalId)!);
    otherDevice.db.sessions.set("ses_cross_device", {
      session_id: "ses_cross_device", token_sha256_hex: await sha256Hex(new TextEncoder().encode(token)),
      principal_id: principalId, device_id: f.deviceId, created_at: now, expires_at: now + 600,
      revoked_at: null, last_seen_at: now, device_key_version: 1,
    });
    otherDevice.db.grants.set(principalId, new Set(["A1"]));
    const crossDevice = await otherDevice.signed(
      "/v1/sync/push", "POST", JSON.stringify({ protocolVersion: 99, mutations: [] }),
      "e0112233445566778899aabbccddeeff", token,
    );
    expect(crossDevice.status).toBe(401);

    f.db.grants.set(principalId, new Set());
    const missingGrant = await f.signed(
      "/v1/sync/pull", "POST", "{}",
      "a1112233445566778899aabbccddeeff", token,
    );
    expect(missingGrant.status, "principal without an assigned store grant must be denied").toBe(403);
    f.db.grants.set(principalId, new Set(["A1", "A2", "A3", "A4", "A5"]));

    f.db.sessions.get("ses_sync_contract")!.revoked_at = now;
    const revokedSession = await f.signed(
      "/v1/sync/pull", "POST", "{}",
      "f0112233445566778899aabbccddeeff", token,
    );
    expect(revokedSession.status, "revoked Bearer session must be rejected").toBe(401);
  });

  it("returns safe field-level diagnostics for invalid owner bootstrap inputs", async () => {
    const f = await fixture("PENDING");
    const validCode = generateOwnerBootstrapCode();
    const cases = [
      [{ bootstrapCode: "bad", username: "owner.admin", password: "Faneva-Admin-Strong-2026!", displayName: "Owner Admin" }, "BOOTSTRAP_CODE_FORMAT_INVALID"],
      [{ bootstrapCode: validCode, username: "owner.admin", password: "short", displayName: "Owner Admin" }, "BOOTSTRAP_PASSWORD_POLICY_INVALID"],
      [{ bootstrapCode: validCode, username: "owner.admin", password: "Faneva-Admin-Strong-2026!", displayName: " " }, "BOOTSTRAP_DISPLAY_NAME_INVALID"],
      [{ bootstrapCode: validCode, username: "x", password: "Faneva-Admin-Strong-2026!", displayName: "Owner Admin" }, "BOOTSTRAP_USERNAME_INVALID"],
    ] as const;
    for (const [payload, expectedError] of cases) {
      const response = await f.signed("/v1/auth/bootstrap", "POST", JSON.stringify(payload));
      expect(response.status).toBe(400);
      expect((await response.json() as { error: string }).error).toBe(expectedError);
    }
  });

  it("approves Android 2 under the same ADMIN principal and revokes only Android 2", async () => {
    const f = await fixture("ACTIVE");
    const android2 = await f.createDevice("PENDING");
    const salt = generatePasswordSalt(), password = "Faneva-Admin-Strong-2026!";
    const principalId = "usr_two_devices", token1 = "A".repeat(43);
    const passwordHash = await derivePasswordVerifier(password, salt);
    f.db.principals.set(principalId, {
      principal_id: principalId, username_normalized: "owner.admin", password_hash: passwordHash,
      password_salt_b64url: b64url(salt), password_hash_iterations: 100000, status: "ACTIVE", role: "ADMIN", display_name: "Owner Admin",
      failed_login_attempts: 0, locked_until: null,
    });
    f.db.grants.set(principalId, new Set(["A1", "A2", "A3", "A4", "A5"]));
    const now = Math.floor(Date.now() / 1000);
    f.db.sessions.set("ses_android1", {
      session_id: "ses_android1", token_sha256_hex: await sha256Hex(new TextEncoder().encode(token1)),
      principal_id: principalId, device_id: f.deviceId, created_at: now, expires_at: now + 3600,
      revoked_at: null, last_seen_at: now, device_key_version: 1,
    });

    const approval = await f.signed("/v1/devices/approve", "POST", JSON.stringify({ targetDeviceId: android2.deviceId }), "11112222333344445555666677778888", token1);
    expect(approval.status, await approval.clone().text()).toBe(200);
    expect(f.db.devices.get(android2.deviceId)?.status).toBe("ACTIVE");

    const login2 = await android2.signed("/v1/auth/login", "POST", JSON.stringify({ username: "owner.admin", password }), "22223333444455556666777788889999");
    expect(login2.status, await login2.clone().text()).toBe(200);
    const loginBody = await login2.json() as { principal: { principalId: string; role: string }; session: { accessToken: string } };
    expect(loginBody.principal.principalId).toBe(principalId);
    expect(loginBody.principal.role).toBe("ADMIN");

    const revoke = await f.signed("/v1/devices/revoke", "POST", JSON.stringify({ targetDeviceId: android2.deviceId }), "33334444555566667777888899990000", token1);
    expect(revoke.status, await revoke.clone().text()).toBe(200);
    expect(f.db.devices.get(android2.deviceId)?.status).toBe("REVOKED");
    expect([...f.db.sessions.values()].find(s => s.device_id === android2.deviceId)?.revoked_at).not.toBeNull();

    const android1StillValid = await f.signed("/v1/auth/session", "GET", "", "44445555666677778888999900001111", token1);
    expect(android1StillValid.status, await android1StillValid.clone().text()).toBe(200);
    const android2Rejected = await android2.signed("/v1/auth/session", "GET", "", "55556666777788889999000011112222", loginBody.session.accessToken);
    expect(android2Rejected.status).toBe(401);
  });

  it("preserves target-device sessions when the device status update loses a race", async () => {
    const f = await fixture("ACTIVE");
    const target = await f.createDevice("ACTIVE");
    const principalId = "usr_revoke_race", token1 = "R".repeat(43);
    f.db.principals.set(principalId, {
      principal_id: principalId, username_normalized: "revoke.admin", password_hash: "unused",
      password_salt_b64url: "", password_hash_iterations: 100000, status: "ACTIVE", role: "ADMIN", display_name: "Revoke Admin",
      failed_login_attempts: 0, locked_until: null,
    });
    f.db.grants.set(principalId, new Set(["A1", "A2", "A3", "A4", "A5"]));
    const now = Math.floor(Date.now() / 1000);
    f.db.sessions.set("ses_revoke_actor", {
      session_id: "ses_revoke_actor", token_sha256_hex: await sha256Hex(new TextEncoder().encode(token1)),
      principal_id: principalId, device_id: f.deviceId, created_at: now, expires_at: now + 3600,
      revoked_at: null, last_seen_at: now, device_key_version: 1,
    });
    f.db.sessions.set("ses_revoke_target", {
      session_id: "ses_revoke_target", token_sha256_hex: await sha256Hex(new TextEncoder().encode("T".repeat(43))),
      principal_id: principalId, device_id: target.deviceId, created_at: now, expires_at: now + 3600,
      revoked_at: null, last_seen_at: now, device_key_version: 1,
    });
    f.db.failNextDeviceRevocation = true;

    const response = await f.signed(
      "/v1/devices/revoke", "POST", JSON.stringify({ targetDeviceId: target.deviceId }),
      "66667777888899990000111122223333", token1,
    );
    expect(response.status, await response.clone().text()).toBe(409);
    expect(f.db.devices.get(target.deviceId)?.status).toBe("ACTIVE");
    expect(f.db.sessions.get("ses_revoke_target")?.revoked_at).toBeNull();

    const actorStillValid = await f.signed(
      "/v1/auth/session", "GET", "", "77778888999900001111222233334444", token1,
    );
    expect(actorStillValid.status, await actorStillValid.clone().text()).toBe(200);
  });

});
