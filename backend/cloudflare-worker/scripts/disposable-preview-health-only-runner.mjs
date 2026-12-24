import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

const PORT = 8787;
const URL = `http://127.0.0.1:${PORT}`;

export function makeLocalHealthOnlyWranglerConfig(source, entrypoint = resolve("src/index.ts")) {
  assert.equal(typeof source, "string", "Source Wrangler config is missing");
  assert.ok(isAbsolute(entrypoint), "Worker entrypoint must be an absolute local path");
  const workerName = source.match(/^name\\s*=\\s*"([^"]+)"\\s*$/m)?.[1];
  const main = source.match(/^main\\s*=\\s*"([^"]+)"\\s*$/m)?.[1];
  const compatibilityDate = source.match(/^compatibility_date\\s*=\\s*"([^"]+)"\\s*$/m)?.[1];
  assert.equal(workerName, "faneva-v2-staging-api",
    "Source config must identify the approved V2 staging source Worker");
  assert.equal(main, "src/index.ts", "Unexpected Worker entrypoint");
  assert.match(compatibilityDate ?? "", /^\\d{4}-\\d{2}-\\d{2}$/,
    "Wrangler compatibility date is missing or invalid");
  assert.equal((source.match(/^\\s*\\[\\[d1_databases\\]\\]\\s*$/gm) ?? []).length, 1,
    "Expected exactly one source D1 binding before removing it");
  assert.match(source, /^FANEVA_ENVIRONMENT\\s*=\\s*"staging"\\s*$/m,
    "Source config must be staging-only");
  return [
    'name = "faneva-v2-local-health-only"',
    `main = ${JSON.stringify(entrypoint)}`,
    `compatibility_date = "${compatibilityDate}"`,
    "",
    "[vars]",
    'FANEVA_ENVIRONMENT = "staging"',
    'FANEVA_STAGING_MAINTENANCE_MODE = "false"',
    "",
  ].join("\\n");
}

function cleanLocalEnvironment(source) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (/^CLOUDFLARE_/i.test(key) || /^(?:CF_API_TOKEN|CF_API_KEY)$/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

async function waitForHealth(child) {
  for (let attempt = 0; attempt < 45; attempt++) {
    if (child.exitCode !== null) throw new Error("Local Wrangler process exited before health check");
    try {
      const response = await fetch(URL + "/health");
      const payload = await response.json();
      if (response.status === 200 && payload.environment === "staging" && payload.ok === true) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error("Local Worker /health check timed out");
}

async function stopPreview(child) {
  if (!child || child.exitCode !== null) return;
  const signalTree = signal => {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {}
  };
  signalTree("SIGTERM");
  await Promise.race([
    new Promise(resolve => child.once("exit", resolve)),
    new Promise(resolve => setTimeout(resolve, 4000)),
  ]);
  if (child.exitCode === null) signalTree("SIGKILL");
}

async function main() {
  const sourceConfig = await readFile("wrangler.toml", "utf8");
  const entrypoint = resolve("src/index.ts");
  await readFile(entrypoint);
  const config = makeLocalHealthOnlyWranglerConfig(sourceConfig, entrypoint);
  const tempDir = await mkdtemp(join(tmpdir(), "faneva-local-health-only-"));
  const configPath = join(tempDir, "wrangler.local-health-only.toml");
  let child = null;
  let output = "";
  try {
    await writeFile(configPath, config, { mode: 0o600 });
    const env = cleanLocalEnvironment(process.env);
    child = spawn("npx", ["--yes", "wrangler@4.168.0", "dev", "--local",
      "--ip", "127.0.0.1", "--port", String(PORT), "--config", configPath], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env,
    });
    child.stdout.on("data", chunk => { output = (output + chunk.toString()).slice(-8000); });
    child.stderr.on("data", chunk => { output = (output + chunk.toString()).slice(-8000); });
    await waitForHealth(child);
    console.log("LOCAL_ONLY_WORKER_HEALTH=PASS");
    console.log("REMOTE_CLOUDFLARE_API_CALLS=NONE");
    console.log("REMOTE_D1_BINDING=NONE");
    console.log("D1_WRITES=NONE");
    console.log("D1_MIGRATIONS=NONE");
    console.log("CLOUDFLARE_CREDENTIALS_EXPOSED_TO_WRANGLER=NONE");
  } catch (error) {
    const safeOutput = output.replace(/Bearer\\s+[^\\s"']+/gi, "Bearer [REDACTED]")
      .replace(/(api[_-]?token|secret|password)(\\s*[:=]\\s*)[^\\s"',;]+/gi, "$1$2[REDACTED]");
    console.error("LOCAL_HEALTH_DIAGNOSTIC=" + JSON.stringify({
      failure: error instanceof Error ? error.message : String(error),
      output: safeOutput || "[no Wrangler output]",
    }));
    throw error;
  } finally {
    await stopPreview(child);
    await rm(tempDir, { recursive: true, force: true });
  }
  console.log("DISPOSABLE_PREVIEW_HEALTH_ONLY=SUCCESS");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
