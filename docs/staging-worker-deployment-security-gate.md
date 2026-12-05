# Staging Worker deployment security gate

This checklist is required before any staging deployment. It is documentation only; it does not change Cloudflare or GitHub account settings.

## Reproducible Worker toolchain

The hardening branch pins these direct dependencies and records the full transitive graph in `backend/cloudflare-worker/package-lock.json`:

- `@cloudflare/vitest-plugin` 1.9.2
- `@cloudflare/workers-types` 5.20261125.1
- `typescript` 5.9.3
- `vitest` 4.1.0
- `wrangler` 4.168.0
- Locked local runtime: Miniflare 5.20261123.1-beta / workerd 1.20261123.1

The local Workers runtime must support the Worker's configured compatibility date `2026-11-18`. Deployment installation uses `npm ci`; the deploy step uses the lockfile-installed Wrangler CLI.

## GitHub Environment: `faneva-v2-staging`

Verify in **Settings → Environments → faneva-v2-staging**:

- [ ] Required reviewers: none configured (single-account operating model; do not require a second account).
- [ ] Wait timer: enabled and set to 15 minutes.
- [ ] Allow administrators to bypass configured protection rules: unchecked.
- [ ] Deployment branches are restricted to `feature/product-edit-delete`.
- [ ] The environment is not configured to allow arbitrary branches or tags.
- [ ] Secrets `CLOUDFLARE_D1_READ_TOKEN`, `CLOUDFLARE_WORKER_READ_TOKEN`, and `CLOUDFLARE_WORKER_DEPLOY_TOKEN` exist in this environment with the least-privilege scopes below.
- [ ] Secrets `CLOUDFLARE_STAGING_D1_MIGRATION_TOKEN` and `CLOUDFLARE_DISPOSABLE_D1_TOKEN` exist as separate D1 write credentials; neither workflow uses the generic `CLOUDFLARE_API_TOKEN` secret.
- [ ] Variable `FANEVA_V2_STAGING_ACCOUNT_ID` identifies the independent V2 staging Cloudflare account.
- [ ] Variable `FANEVA_V2_STAGING_D1_ID` is exactly `db0a27e3-898c-4116-8730-7bd1da1a1a10`.
- [ ] No V1 account, Worker, D1 database, or credential is referenced.

Do not paste token values or account secrets into issues, PR comments, workflow logs, or chat.

## Cloudflare API credentials

The deployment workflow deploys an existing Worker and performs read-only identity/preflight requests. The token should be account-scoped to the independent V2 staging account and restricted to the named Worker wherever Cloudflare supports per-Worker scoping.

Expected minimum access to validate against Cloudflare's current Developer Platform roles and API-token UI:

- Secret `CLOUDFLARE_WORKER_DEPLOY_TOKEN`: **Workers Scripts Edit**, scoped to the existing `faneva-v2-staging-api` Worker (used only by the Wrangler deploy step).
- Secret `CLOUDFLARE_WORKER_READ_TOKEN`: **Workers Scripts Read**, scoped to the existing `faneva-v2-staging-api` Worker (used to verify the live D1 binding and read the workers.dev subdomain metadata).
- Secret `CLOUDFLARE_D1_READ_TOKEN`: **D1 Content Read-Only**, scoped to `faneva-v2-staging-db` (used to verify D1 identity and query migration state).
- Grant **Account Metadata Read-Only** only if Cloudflare requires it for the workers.dev-subdomain lookup; do not broaden permissions pre-emptively.

The deployment workflow intentionally separates read and deploy credentials. The deploy token is used only for the Wrangler deployment command; the two read tokens are used for preflight and post-deploy verification. Deploying a Worker with a D1 binding does not itself require D1 write permissions. This workflow queries D1 only for read-only identity and migration checks. No D1 write role is needed.

The separate disposable authenticated roundtrip workflow has its own credentials and authorization gates; do not reuse its D1/admin or remote-preview credentials as the staging deployment token.

D1 write credentials are deliberately separated by workflow:

- `CLOUDFLARE_STAGING_D1_MIGRATION_TOKEN` is used only by the protected staging migration workflow and should be backed by the Cloudflare `FANEVA-V2-D1-EDIT` token.
- `CLOUDFLARE_DISPOSABLE_D1_TOKEN` is used only by the disposable authenticated roundtrip workflow and should be backed by the Cloudflare `FANEVA-V2-DISPOSABLE-D1-CI` token.
- `CLOUDFLARE_D1_BACKUP_TOKEN` remains separate for the encrypted staging backup workflow, which requires D1 export capability.
- Never map both staging and disposable D1 write workflows to one shared generic D1 secret.

Do **not** grant Workers Admin, D1 Editor/Admin, unrelated account-wide product roles, Workers Routes Write, or zone-wide permissions for this workers.dev-only deployment unless a documented feature change proves they are required.

The deployment workflow must not run D1 migrations or mutate D1 rows. Database migration/bootstrap/roundtrip workflows remain separate and require their own explicit disposable-D1 safety gates.

## Evidence to record before deployment

- [ ] Screenshot or written confirmation of Environment protection settings (do not include secret values).
- [ ] Cloudflare token permission names and resource scope (never the token itself).
- [ ] Successful read-only staging preflight proving the expected D1 name/UUID and current Worker binding.
- [ ] Successful CI on the exact commit to be deployed.
- [ ] Successful authenticated disposable-D1 roundtrip on the exact same commit and branch.
- [ ] Explicit deployment authorization from the user.

A successful CI run does not prove that Environment protection or Cloudflare token permissions are configured correctly. Keep those as separate manual verification gates.
