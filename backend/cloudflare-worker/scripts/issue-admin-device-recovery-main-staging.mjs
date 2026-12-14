#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";

export const EXPECTED_STAGING_D1_ID = "db0a27e3-898c-4116-8730-7bd1da0a1a10";
export const EXPECTED_STAGING_D1_NAME = "faneva-v2-staging-db";
export const EXPECTED_STAGING_WORKER_NAME = "faneva-v2-staging-api";
export const EXPECTED_STAGING_WORKER_URL = "https://faneva-v2-staging-api.fanyaina29.workers.dev";
export const RECOVERY_TTL_SECONDS = 900;
export const REQUIRED_ISSUER_CONFIRMATION = "ISSUE_MAIN_STAGING_ADMIN_DEVICE_RECOVERY";
const API_ROOT = "https://api.cloudflare.com/client/v4";

export function generateRecoveryCode() { return randomBytes(32).toString("base64url"); }
export function hashRecoveryCode(code) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw new Error("RECOVERY_CODE_INVALID");
  return createHash("sha256").update(code, "utf8").digest("hex");
}
function randomRecoveryId() { return "recovery_" + randomBytes(16).toString("hex"); }

async function cfJson(fetchImpl, url, token, init = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
  } catch {
    throw new Error("CLOUDFLARE_API_UNREACHABLE");
  }
  let payload;
  try { payload = await response.json(); }
  catch { throw new Error("CLOUDFLARE_API_RESPONSE_INVALID"); }
  if (!response.ok || payload.success !== true) throw new Error("CLOUDFLARE_API_REQUEST_FAILED");
  return payload;
}
async function d1Query(fetchImpl, accountId, token, sql, params = []) {
  const payload = await cfJson(
    fetchImpl,
    `${API_ROOT}/accounts/${accountId}/d1/database/${EXPECTED_STAGING_D1_ID}/query`,
    token,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sql, params }) },
  );
  const result = payload.result?.[0];
  if (!result || result.success !== true) throw new Error("D1_QUERY_FAILED");
  return result;
}

/**
 * Main Staging-only challenge issuer.
 * The raw code is returned only to the interactive caller; only SHA-256 is persisted.
 * An expired ISSUED challenge is conditionally locked before a replacement is
 * inserted. Unexpired challenges always cause a fail-closed refusal.
 */
export async function issueMainStagingAdminDeviceRecovery({
  confirmation, d1Token, workerReadToken, accountId, databaseId,
  targetDeviceId, adminUsername, beforePersist, fetchImpl = fetch, now = Math.floor(Date.now() / 1000),
}) {
  if (confirmation !== REQUIRED_ISSUER_CONFIRMATION) throw new Error("TYPED_CONFIRMATION_REQUIRED");
  if (!d1Token || !workerReadToken || !/^[a-f0-9]{32}$/i.test(accountId ?? "")) {
    throw new Error("CLOUDFLARE_CREDENTIALS_INVALID");
  }
  if (databaseId !== EXPECTED_STAGING_D1_ID) throw new Error("STAGING_D1_ID_MISMATCH");
  if (!/^dev_[a-f0-9]{64}$/.test(targetDeviceId ?? "")) throw new Error("TARGET_DEVICE_ID_INVALID");
  if (!/^[a-zA-Z0-9._-]{3,64}$/.test(adminUsername ?? "")) throw new Error("ADMIN_USERNAME_INVALID");
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error("ISSUED_AT_INVALID");

  const root = `${API_ROOT}/accounts/${accountId}`;
  const database = await cfJson(
    fetchImpl, `${root}/d1/database/${EXPECTED_STAGING_D1_ID}`, d1Token,
  );
  if (database.result?.uuid !== EXPECTED_STAGING_D1_ID ||
      database.result?.name !== EXPECTED_STAGING_D1_NAME) {
    throw new Error("STAGING_D1_IDENTITY_MISMATCH");
  }
  const worker = await cfJson(
    fetchImpl, `${root}/workers/scripts/${EXPECTED_STAGING_WORKER_NAME}/settings`, workerReadToken,
  );
  if (!(worker.result?.bindings ?? []).some(binding =>
    binding.type === "d1" && binding.name === "DB" && binding.id === EXPECTED_STAGING_D1_ID)) {
    throw new Error("STAGING_WORKER_D1_BINDING_MISMATCH");
  }
  let healthResponse;
  try { healthResponse = await fetchImpl(EXPECTED_STAGING_WORKER_URL + "/health", { headers: { Accept: "application/json" } }); }
  catch { throw new Error("STAGING_WORKER_HEALTH_UNREACHABLE"); }
  if (!healthResponse.ok) throw new Error("STAGING_WORKER_HEALTH_UNAVAILABLE");
  let health;
  try { health = await healthResponse.json(); }
  catch { throw new Error("STAGING_WORKER_HEALTH_INVALID"); }
  if (health.ok !== true || health.environment !== "staging" ||
      health.service !== "faneva-v2-staging" || health.maintenanceMode !== false) {
    throw new Error("STAGING_WORKER_NOT_READY_FOR_RECOVERY_WINDOW");
  }

  const admins = await d1Query(fetchImpl, accountId, d1Token,
    "SELECT principal_id,username_normalized FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE'");
  if ((admins.results ?? []).length !== 1) throw new Error("EXACTLY_ONE_ACTIVE_ADMIN_REQUIRED");
  const admin = admins.results[0];
  if (admin.username_normalized !== adminUsername.toLowerCase()) {
    throw new Error("ACTIVE_ADMIN_USERNAME_MISMATCH");
  }
  const device = await d1Query(fetchImpl, accountId, d1Token,
    "SELECT device_id,status FROM device_registry WHERE device_id=?1", [targetDeviceId]);
  if (device.results?.length !== 1 || device.results[0].status !== "PENDING") {
    throw new Error("TARGET_DEVICE_NOT_PENDING");
  }

  const outstanding = await d1Query(fetchImpl, accountId, d1Token,
    "SELECT recovery_id,status,expires_at FROM admin_device_recovery_challenges WHERE status='ISSUED'");
  const outstandingRows = outstanding.results ?? [];
  if (outstandingRows.length > 1) {
    throw new Error("MULTIPLE_OUTSTANDING_RECOVERY_CHALLENGES_REFUSING_TO_MUTATE");
  }
  if (outstandingRows.length === 1) {
    const challenge = outstandingRows[0];
    if (challenge.status !== "ISSUED" || !Number.isSafeInteger(Number(challenge.expires_at)) ||
        Number(challenge.expires_at) > now) {
      throw new Error("OUTSTANDING_RECOVERY_CHALLENGE_EXISTS_REFUSING_TO_MUTATE");
    }
    const locked = await d1Query(fetchImpl, accountId, d1Token,
      "UPDATE admin_device_recovery_challenges SET status='LOCKED',failed_attempts=5 WHERE recovery_id=?1 AND status='ISSUED' AND expires_at<=?2",
      [challenge.recovery_id, String(now)]);
    if ((locked.meta?.changes ?? 0) !== 1) {
      throw new Error("EXPIRED_RECOVERY_CHALLENGE_LOCK_FAILED_REFUSING_TO_ISSUE");
    }
  }

  const code = generateRecoveryCode();
  if (beforePersist !== undefined) {
    if (typeof beforePersist !== "function") throw new Error("RECOVERY_PREPERSIST_CALLBACK_INVALID");
    await beforePersist(code);
  }
  const recoveryId = randomRecoveryId();
  const inserted = await d1Query(fetchImpl, accountId, d1Token,
    "INSERT INTO admin_device_recovery_challenges(recovery_id,code_sha256_hex,principal_id,device_id,status,issued_at,expires_at,failed_attempts) SELECT ?1,?2,?3,?4,'ISSUED',?5,?6,0 WHERE EXISTS(SELECT 1 FROM auth_principals WHERE principal_id=?3 AND role='ADMIN' AND status='ACTIVE') AND EXISTS(SELECT 1 FROM device_registry WHERE device_id=?4 AND status='PENDING') AND NOT EXISTS(SELECT 1 FROM admin_device_recovery_challenges WHERE status='ISSUED')",
    [recoveryId, hashRecoveryCode(code), admin.principal_id, targetDeviceId, String(now), String(now + RECOVERY_TTL_SECONDS)]);
  if ((inserted.meta?.changes ?? 0) !== 1) throw new Error("RECOVERY_CHALLENGE_INSERT_FAILED");
  return { code, expiresAt: now + RECOVERY_TTL_SECONDS };
}

async function main() {
  if (!stdin.isTTY || !stdout.isTTY || process.env.CI === "true") {
    throw new Error("INTERACTIVE_TERMINAL_REQUIRED_REFUSING_TO_PRINT_RECOVERY_CODE");
  }
  const d1Token = process.env.CLOUDFLARE_STAGING_D1_WRITE_TOKEN ?? "";
  const workerReadToken = process.env.CLOUDFLARE_WORKER_READ_TOKEN ?? "";
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
  const databaseId = process.env.FANEVA_V2_STAGING_D1_ID ?? "";
  if (!d1Token || !workerReadToken || !accountId || !databaseId) {
    throw new Error("REQUIRED_ENVIRONMENT_VARIABLE_MISSING");
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    stdout.write(`TARGET: MAIN STAGING ONLY — ${EXPECTED_STAGING_D1_NAME} (${EXPECTED_STAGING_D1_ID})\\n`);
    stdout.write("This operation writes one 15-minute recovery challenge to Main Staging D1.\\n");
    const adminUsername = (await rl.question("Existing ACTIVE ADMIN username: ")).trim();
    const targetDeviceId = (await rl.question("Exact newly enrolled PENDING device ID: ")).trim();
    const confirmation = (await rl.question(
      `Type exactly ${REQUIRED_ISSUER_CONFIRMATION} to authorize this Main Staging D1 write: `,
    )).trim();
    const result = await issueMainStagingAdminDeviceRecovery({
      confirmation, d1Token, workerReadToken, accountId, databaseId, targetDeviceId, adminUsername,
    });
    stdout.write("\\nONE-TIME ADMIN DEVICE RECOVERY CODE (show once; keep private):\\n");
    stdout.write(result.code + "\\n");
    stdout.write(`Expires at Unix time: ${result.expiresAt}\\n`);
    stdout.write("Do not paste this code into chat, GitHub, CI logs, or screenshots.\\n");
  } finally {
    rl.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : "RECOVERY_ISSUER_FAILED");
    process.exitCode = 1;
  });
}
