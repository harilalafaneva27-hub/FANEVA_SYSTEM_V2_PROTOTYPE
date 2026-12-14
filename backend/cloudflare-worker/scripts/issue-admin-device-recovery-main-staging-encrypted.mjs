#!/usr/bin/env node
import { unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueMainStagingAdminDeviceRecovery } from "./issue-admin-device-recovery-main-staging.mjs";

export function encryptRecoveryCode({ code, recipient, outputPath, spawn = spawnSync }) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(code ?? "")) throw new Error("RECOVERY_CODE_INVALID");
  if (!/^age1[0-9a-z]{58}$/.test(recipient ?? "")) throw new Error("AGE_RECIPIENT_INVALID");
  const result = spawn("age", ["-r", recipient], {
    input: code,
    encoding: null,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout) ||
      !result.stdout.toString("utf8").startsWith("age-encryption.org/v1\n")) {
    throw new Error("AGE_ENCRYPTION_FAILED");
  }
  writeFileSync(outputPath, result.stdout, { mode: 0o600, flag: "wx" });
  return result.stdout.length;
}

async function main() {
  const required = [
    "CLOUDFLARE_STAGING_D1_WRITE_TOKEN", "CLOUDFLARE_WORKER_READ_TOKEN",
    "CLOUDFLARE_ACCOUNT_ID", "FANEVA_V2_STAGING_D1_ID",
    "RECOVERY_ADMIN_USERNAME", "RECOVERY_DEVICE_ID",
    "RECOVERY_CONFIRMATION", "AGE_RECIPIENT",
  ];
  for (const key of required) if (!process.env[key]) throw new Error("REQUIRED_INPUT_MISSING");
  if (process.env.FANEVA_V2_STAGING_D1_ID !== "db0a27e3-898c-4116-8730-7bd1da0a1a10") {
    throw new Error("MAIN_STAGING_D1_ID_MISMATCH");
  }
  const outputPath = join(process.env.RUNNER_TEMP || tmpdir(), "faneva-main-staging-admin-recovery.age");
  const preflightPath = outputPath + ".preflight";
  encryptRecoveryCode({
    code: "A".repeat(43),
    recipient: process.env.AGE_RECIPIENT,
    outputPath: preflightPath,
  });
  unlinkSync(preflightPath);

  let encryptedBytes = 0;
  const issued = await issueMainStagingAdminDeviceRecovery({
    confirmation: process.env.RECOVERY_CONFIRMATION,
    d1Token: process.env.CLOUDFLARE_STAGING_D1_WRITE_TOKEN,
    workerReadToken: process.env.CLOUDFLARE_WORKER_READ_TOKEN,
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    databaseId: process.env.FANEVA_V2_STAGING_D1_ID,
    targetDeviceId: process.env.RECOVERY_DEVICE_ID,
    adminUsername: process.env.RECOVERY_ADMIN_USERNAME,
    beforePersist(code) {
      encryptedBytes = encryptRecoveryCode({
        code,
        recipient: process.env.AGE_RECIPIENT,
        outputPath,
      });
    },
  });
  process.stdout.write("MAIN_STAGING_RECOVERY_CODE_ENCRYPTED=SUCCESS\n");
  process.stdout.write("PLAINTEXT_RECOVERY_CODE_EXPOSED=NO\n");
  process.stdout.write(`ENCRYPTED_ARTIFACT_BYTES=${encryptedBytes}\n`);
  process.stdout.write(`RECOVERY_EXPIRES_AT_UNIX=${issued.expiresAt}\n`);
}
main().catch((error) => {
  process.stderr.write((error instanceof Error ? error.message : "RECOVERY_ENCRYPTION_FAILED") + "\n");
  process.exitCode = 1;
});
