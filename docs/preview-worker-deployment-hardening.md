# Preview and staging Worker deployment hardening

## Scope and safety boundary

This hardening changes deployment workflow configuration and credential references only. It does not deploy a Worker, create or modify a Cloudflare resource, run a D1 migration, or write to the main staging or disposable D1. The validation workflow is static and has no Cloudflare credentials.

## Exact Wrangler version

Both isolated preview deployment workflows use Wrangler `4.168.0`, matching `backend/cloudflare-worker/package.json` and `package-lock.json`. Floating `wrangler@4` references are forbidden in these deployment workflows.

## GitHub Environment: `preview-worker-deploy`

Create this Environment in **Repository Settings → Environments** before enabling preview deployments.

- Deployment branches/tags: selected branches only:
  - `feature/product-edit-delete` (the repository default branch used by both manually gated preview workflows)
- Do not allow arbitrary branches or tags.
- Do not add required reviewers; the repository has one authorized operator and the workflows require exact manual confirmation inputs.
- Do not enable administrator bypass if the setting is available.

Create these Environment secrets (never paste their values into chat or commit them):

| Secret | Scope |
|---|---|
| `CLOUDFLARE_WORKER_DEPLOY_TOKEN` | Workers Scripts deployment and Worker secret management only; independent V2 Cloudflare account |
| `CLOUDFLARE_ACCOUNT_ID` | Independent V2 Cloudflare account ID |
| `DIAGNOSTIC_TOKEN` | Argon2id diagnostic Worker bearer secret |
| `PBKDF2_DIAGNOSTIC_TOKEN` | PBKDF2 diagnostic Worker bearer secret |

## Cloudflare token separation

### Existing D1 administration

- Keep the existing `CLOUDFLARE_API_TOKEN` in the `faneva-v2-staging` Environment for D1 administration workflows (backup/migrations).
- Restrict it to the independent V2 account and D1 Edit permissions required for migrations and backup/export. It must not have Workers Scripts permissions.
- Add a separate `CLOUDFLARE_D1_READ_TOKEN` with D1 Read only for D1 identity and migration-state preflight checks.

### Staging D1 and Worker read/deploy access

Add these secrets to the existing `faneva-v2-staging` Environment:

| Secret | Minimum purpose |
|---|---|
| `CLOUDFLARE_D1_READ_TOKEN` | D1 database identity and migration-state reads only |
| `CLOUDFLARE_WORKER_READ_TOKEN` | Workers Scripts/settings read only, for live D1-binding and account-subdomain checks |
| `CLOUDFLARE_WORKER_DEPLOY_TOKEN` | Workers Scripts deployment/write and Worker secret management only; no D1 permissions |

The staging deploy workflow maps each token only to its corresponding operation. D1 backup/migration workflows retain the D1 administration token for Wrangler D1 operations and use the separate D1 read token plus Worker read token for live Worker binding preflight. The read-only preflight workflow uses D1 read and Worker read tokens separately; pull-request runs are offline and never call Cloudflare.

### Isolated preview Worker deployment

The `preview-worker-deploy` Environment uses its own `CLOUDFLARE_WORKER_DEPLOY_TOKEN`. Both diagnostic deployment workflows are restricted to `feature/product-edit-delete` and require their exact dispatch confirmation phrase. Do not reuse the D1 administration token. The preview Worker deployment token must have no D1 permissions.

Do not put these tokens in repository-wide or organization-wide secrets. Keep them scoped to the relevant GitHub Environment and independent V2 Cloudflare account.

## Required CI check / ruleset

The PR validation workflow emits this required status check:

`preview-deployment-hardening` (GitHub Actions check-run name)

Add that exact check to the active ruleset protecting `feature/product-edit-delete` (the repository default branch). Retain PR-required, deletion, and non-fast-forward protections. Do not add reviewer requirements because there is one authorized operator.

GitHub Environment configuration, Environment secrets, Cloudflare token creation/scopes, and ruleset required-check settings are account/repository settings, not files in a PR. They must be configured in GitHub and Cloudflare settings. This PR cannot safely create secret values or alter those external settings.

## Validation

The credential-free workflow checks:
- exact Wrangler pin and matching package lock;
- manual dispatch, exact branch and confirmation gates;
- dedicated preview Environment and Worker-only token references;
- absence of D1 bindings in both preview Worker configs;
- separate D1-read, Worker-read, and Worker-deploy credentials for staging deployment.

No deployment is run by this PR.
