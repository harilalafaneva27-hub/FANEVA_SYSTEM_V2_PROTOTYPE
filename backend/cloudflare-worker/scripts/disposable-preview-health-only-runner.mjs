import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createWranglerLocalPreviewEnv,
  makeTemporaryWranglerConfig,
  redactWranglerPreviewOutput,
} from "./disposable-staging-d1-live-runner.mjs";

const ACCOUNT_ID = "b348dbb1c44604771fe12727de99b560";
const DATABASE_NAME = "faneva-v2-disposable-46154399479-1";
const DATABASE_ID = "6ea4e62c-d611-4217-a198-bb88d276b1e9";
const PREVIEW_WORKER_NAME = "faneva-v2-staging-api";
const PORT = 8787;
const URL = `http://127.0.0.1:${PORT}`;
const API = "https://api.cloudflare.com/client/v4";

export function validatePreviewOnlyInputs(input) {
  assert.equal(input.environment, "staging", "Only STAGING is permitted");
  assert.equal(input.databaseName, DATABASE_NAME, "Only the approved disposable D1 name is permitted");
  assert.equal(input.databaseId, DATABASE_ID, "Only the approved disposable D1 UUID is permitted");
  assert.equal(input.confirmDatabaseName, DATABASE_NAME, "Database name confirmation does not match");
  assert.equal(input.confirmDatabaseId, DATABASE_ID, "Database UUID confirmation does not match");
  return Object.freeze({ environment: "staging", databaseName: DATABASE_NAME, databaseId: DATABASE_ID });
}

async function verifyReadOnlyIdentity(accountId, target) {
  assert.equal(accountId, ACCOUNT_ID, "Cloudflare account is not the approved V2 account");
  const response = await fetch(`${API}/accounts/${accountId}/d1/database/${target.databaseId}`, {
    method: "GET",
    headers: { authorization: `Bearer ${process.env.CLOUDFLARE_D1_READ_TOKEN}` },
  });
  const payload = await response.json().catch(() => ({}));
  assert.equal(response.ok && payload.success === true, true,
    `Read-only Cloudflare D1 identity lookup failed (HTTP ${response.status})`);
  assert.equal(payload.result?.uuid, DATABASE_ID, "D1 UUID read-back mismatch");
  assert.equal(payload.result?.name, DATABASE_NAME, "D1 name read-back mismatch");
}

async function waitForHealth(child) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null) throw new Error("Local Wrangler preview exited before health check");
    try {
      const response = await fetch(URL + "/health");
      const payload = await response.json();
      if (response.status === 200 && payload.environment === "staging") return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error("Local Wrangler preview health check timed out");
}

async function stopPreview(child) {
  if (!child || child.exitCode !== null) return;
  const signalTree = signal => {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {}
  };
  await new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (!settled) { settled = true; clearTimeout(timeout); resolve(); }
    };
    const timeout = setTimeout(() => { signalTree("SIGKILL"); finish(); }, 5000);
    child.once("exit", finish);
    signalTree("SIGTERM");
  });
}

async function main() {
  const target = validatePreviewOnlyInputs({
    environment: process.env.INPUT_ENVIRONMENT,
    databaseName: process.env.INPUT_DATABASE_NAME,
    databaseId: process.env.INPUT_DATABASE_ID,
    confirmDatabaseName: process.env.INPUT_CONFIRM_DATABASE_NAME,
    confirmDatabaseId: process.env.INPUT_CONFIRM_DATABASE_ID,
  });
  assert.ok(process.env.CLOUDFLARE_D1_READ_TOKEN, "D1 read-only identity token is missing");
  assert.ok(process.env.CLOUDFLARE_REMOTE_PREVIEW_TOKEN, "Worker-scoped remote preview token is missing");
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  assert.equal(accountId, ACCOUNT_ID, "Cloudflare account ID mismatch");
  await verifyReadOnlyIdentity(accountId, target);
  console.log("PREVIEW_ONLY_D1_IDENTITY_READ_ONLY=PASS");

  const runId = crypto.randomUUID();
  const tempDir = await mkdtemp(join(tmpdir(), "faneva-preview-health-only-"));
  const configPath = join(process.cwd(), ".wrangler-preview-health-" + runId + ".toml");
  let child = null;
  let output = "";
  try {
    const sourceConfig = await readFile("wrangler.toml", "utf8");
    const config = makeTemporaryWranglerConfig(sourceConfig,
      target.databaseName, target.databaseId, runId, PREVIEW_WORKER_NAME);
    await writeFile(configPath, config, { mode: 0o600 });
    const previewBaseEnv = { ...process.env, CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_D1_READ_TOKEN };
    delete previewBaseEnv.CLOUDFLARE_D1_READ_TOKEN;
    child = spawn("npx", ["--yes", "wrangler@4.168.0", "dev", "--ip", "127.0.0.1",
      "--port", String(PORT), "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: { ...createWranglerLocalPreviewEnv(previewBaseEnv), FANEVA_ENVIRONMENT: "staging" },
    });
    child.stdout.on("data", chunk => { output = (output + chunk.toString()).slice(-12000); });
    child.stderr.on("data", chunk => { output = (output + chunk.toString()).slice(-12000); });
    try {
      await waitForHealth(child);
    } catch (error) {
      const safe = redactWranglerPreviewOutput(output, [
        process.env.CLOUDFLARE_API_TOKEN,
        process.env.CLOUDFLARE_REMOTE_PREVIEW_TOKEN,
        process.env.CLOUDFLARE_ACCOUNT_ID,
      ]);
      console.error("PREVIEW_ONLY_WRANGLER_DIAGNOSTIC=" + JSON.stringify({
        failure: error.message, output: safe || "[no Wrangler output]",
      }));
      throw error;
    }
    console.log("PREVIEW_ONLY_WORKER_HEALTH=PASS");
    console.log("PREVIEW_ONLY_D1_WRITES=NONE");
    console.log("PREVIEW_ONLY_MIGRATIONS=NONE");
  } finally {
    await stopPreview(child);
    await rm(tempDir, { recursive: true, force: true });
    await rm(configPath, { force: true });
  }
  console.log("DISPOSABLE_D1_PREVIEW_HEALTH_ONLY=SUCCESS");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
