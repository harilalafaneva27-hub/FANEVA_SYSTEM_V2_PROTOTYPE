import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const root = new URL("../../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");


const disposableSyncWorkflow = read(".github/workflows/disposable-worker-sync-preview.yml");
assert.ok(disposableSyncWorkflow.includes('[[ "$DB_NAME" == "faneva-v2-disposable-47779880941-1" ]]'), "Disposable sync deployment must pin the exact approved D1 name");
assert.ok(disposableSyncWorkflow.includes('[[ "$DB_ID" == "60017657-0fd2-43c7-89d4-cad3be6ebaec" ]]'), "Disposable sync deployment must pin the exact approved D1 UUID");
assert.ok(!disposableSyncWorkflow.includes('[[ "$DB_NAME" == faneva-v2-disposable-* ]]'), "Disposable sync deployment must reject wildcard D1 names");
assert.ok(disposableSyncWorkflow.includes('[[ "$DB_ID" != "db0a27e3-898c-4116-8730-7bd1da0a1a10" ]]'), "Main staging D1 must remain explicitly forbidden");
assert.ok(disposableSyncWorkflow.includes('secrets.CLOUDFLARE_DISPOSABLE_WORKER_DEPLOY_TOKEN'), "Disposable Worker deployment must use its dedicated deploy token");
assert.ok(disposableSyncWorkflow.includes('secrets.CLOUDFLARE_D1_READ_TOKEN'), "Disposable D1 identity and migration checks must use read-only D1 credentials");

const previewCases = [
  {
    path: ".github/workflows/argon2id-preview-deployment-gated.yml",
    branch: "feature/product-edit-delete",
    confirmation: "DEPLOY_ISOLATED_PREVIEW",
    config: "wrangler.argon2id-preview.toml",
    worker: "faneva-v2-argon2id-preview-diagnostic",
    diagnosticSecret: "DIAGNOSTIC_TOKEN",
  },
  {
    path: ".github/workflows/pbkdf2-preview-deployment-gated.yml",
    branch: "feature/product-edit-delete",
    confirmation: "DEPLOY_PBKDF2_DIAGNOSTIC_ONLY",
    config: "wrangler.pbkdf2-preview.toml",
    worker: "faneva-v2-pbkdf2-preview-diagnostic",
    diagnosticSecret: "PBKDF2_DIAGNOSTIC_TOKEN",
  },
];

for (const item of previewCases) {
  const workflow = read(item.path);
  const config = read("backend/cloudflare-worker/" + item.config);
  const pbkdfWorker = item.worker.startsWith("faneva-v2-pbkdf2")
    ? read("backend/cloudflare-worker/scripts/pbkdf2-preview-diagnostic-worker.ts")
    : "";
  assert.ok(workflow.includes("on:\n  workflow_dispatch:"), item.path + ": manual trigger required");
  assert.ok(workflow.includes("github.ref == 'refs/heads/" + item.branch + "'"), item.path + ": exact branch gate required");
  assert.ok(workflow.includes("inputs.confirm_deployment == '" + item.confirmation + "'"), item.path + ": explicit confirmation required");
  assert.ok(workflow.includes("environment: preview-worker-deploy"), item.path + ": dedicated Environment required");
  assert.ok(workflow.includes("permissions:\n  contents: read"), item.path + ": least-privilege GITHUB_TOKEN required");
  assert.ok(workflow.includes("CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_WORKER_DEPLOY_TOKEN }}"), item.path + ": isolated Worker token required");
  assert.ok(workflow.includes("CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}"), item.path + ": account ID secret required");
  assert.ok(workflow.includes(item.diagnosticSecret + ": ${{ secrets." + item.diagnosticSecret + " }}"), item.path + ": diagnostic secret required");
  assert.ok(workflow.includes("wrangler@4.168.0"), item.path + ": exact Wrangler version must be pinned");
  assert.ok(!workflow.includes("wrangler@4 "), item.path + ": floating Wrangler version forbidden");
  assert.ok(!workflow.includes("secrets.CLOUDFLARE_API_TOKEN"), item.path + ": D1 token reuse forbidden");
  assert.ok(workflow.includes("wrangler@4.168.0 deploy --config " + item.config), item.path + ": isolated config deploy required");
  assert.ok(workflow.includes("wrangler@4.168.0 secret put DIAGNOSTIC_TOKEN --config " + item.config), item.path + ": diagnostic secret provisioning required");
  assert.ok(!/d1_databases|database_id|database_name/i.test(config), item.path + ": preview config must not bind D1");
  assert.ok(config.includes('name = "' + item.worker + '"'), item.path + ": exact Worker name required");
  if (pbkdfWorker) {
    assert.ok(pbkdfWorker.includes("d1Configured: false"), "PBKDF2 diagnostic Worker must explicitly remain D1-free");
    assert.ok(pbkdfWorker.includes("derivePasswordVerifier"), "PBKDF2 diagnostic must call the backend password verifier");
    assert.ok(pbkdfWorker.includes("PASSWORD_PBKDF2_ITERATIONS") && pbkdfWorker.includes("PASSWORD_PBKDF2_LEGACY_ITERATIONS"), "PBKDF2 diagnostic must use only backend-supported iteration profiles");
  }
}

const argonValidator = read("backend/cloudflare-worker/scripts/validate-argon2id-preview-profile-setup.mjs");
assert.ok(argonValidator.includes("secrets.CLOUDFLARE_WORKER_DEPLOY_TOKEN"), "Argon2id validator must expect the dedicated Worker deployment secret");
assert.ok(argonValidator.includes("wrangler@4.168.0"), "Argon2id validator must enforce exact Wrangler pin");

const stagingDeploy = read(".github/workflows/staging-worker-deploy.yml");
const preflight = read("backend/cloudflare-worker/scripts/staging-d1-readonly-preflight.sh");
assert.ok(stagingDeploy.includes("CLOUDFLARE_D1_READ_TOKEN: ${{ secrets.CLOUDFLARE_D1_READ_TOKEN }}"), "staging deploy must use a D1 read-only token");
assert.ok(stagingDeploy.includes("CLOUDFLARE_WORKER_READ_TOKEN: ${{ secrets.CLOUDFLARE_WORKER_READ_TOKEN }}"), "staging deploy must use a Worker read-only token");
assert.ok(stagingDeploy.includes("CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_WORKER_DEPLOY_TOKEN }}"), "staging deploy must use a dedicated Worker deployment token");
assert.ok(!stagingDeploy.includes("secrets.CLOUDFLARE_API_TOKEN"), "staging deployment must not use D1 administration token");
assert.ok(preflight.includes("Bearer $CLOUDFLARE_D1_READ_TOKEN"), "D1 identity read must use D1 token");
assert.ok(preflight.includes("Bearer $CLOUDFLARE_WORKER_READ_TOKEN"), "Worker binding read must use Worker read token");

for (const p of [
  ".github/workflows/staging-d1-backup.yml",
  ".github/workflows/staging-d1-apply-migrations.yml",
  ".github/workflows/staging-d1-readonly-preflight.yml",
]) {
  const workflow = read(p);
  assert.ok(workflow.includes("CLOUDFLARE_WORKER_READ_TOKEN: ${{ secrets.CLOUDFLARE_WORKER_READ_TOKEN }}"), p + ": Worker read token required for binding preflight");
  assert.ok(workflow.includes("CLOUDFLARE_D1_READ_TOKEN: ${{ secrets.CLOUDFLARE_D1_READ_TOKEN }}"), p + ": D1 read token mapping required");
}

const pinnedFiles = [
  ".github/workflows/argon2id-preview-deployment-gated.yml",
  ".github/workflows/pbkdf2-preview-deployment-gated.yml",
  ".github/workflows/argon2id-preview-profiling-setup-audit.yml",
  ".github/workflows/staging-d1-backup.yml",
  ".github/workflows/staging-d1-apply-migrations.yml",
  "backend/cloudflare-worker/scripts/validate-argon2id-preview-profile-setup.mjs",
  "backend/cloudflare-worker/scripts/provision-disposable-d1-and-audit.mjs",
  "backend/cloudflare-worker/scripts/disposable-staging-d1-live-runner.mjs",
  "backend/cloudflare-worker/scripts/pbkdf2-runtime-diagnostic.mjs",
  "backend/cloudflare-worker/scripts/argon2id-single-request-smoke.mjs",
];
for (const p of pinnedFiles) {
  const source = read(p);
  assert.ok(source.includes("wrangler@4.168.0"), p + ": exact Wrangler version must be pinned");
  assert.ok(!/wrangler@4(?!\.168\.0)/.test(source), p + ": floating Wrangler version forbidden");
}

const pkg = JSON.parse(read("backend/cloudflare-worker/package.json"));
const lock = JSON.parse(read("backend/cloudflare-worker/package-lock.json"));
assert.equal(pkg.devDependencies.wrangler, "4.168.0");
assert.equal(lock.packages["node_modules/wrangler"]?.version, "4.168.0");

console.log("PASS: preview and staging deployment credentials are separated; Wrangler is pinned; D1 and Worker metadata checks use distinct tokens");
