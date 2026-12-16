# FANEVA SYSTEM V2 — Cloudflare Worker backend

This directory contains the FANEVA SYSTEM V2 Worker source, ten reviewed D1 migrations (0001–0010), isolated Staging and Production Wrangler configurations, and offline verification suites. It is not the legacy V1 application.

## Runtime contract

The Worker uses the D1 binding `DB` and accepts only the explicit `FANEVA_ENVIRONMENT` values `staging`, `disposable`, or `production`. Each deployment must use its matching isolated Wrangler configuration and D1 database. Production uses `wrangler.production.toml` and starts with `FANEVA_PRODUCTION_MAINTENANCE_MODE=true`; do not disable maintenance mode until Production D1 identity, all migrations, Worker binding, health/readiness, and release APK have been independently verified and a separate go-live approval is given. Device requests use the Android Keystore P-256 signing protocol: the Worker validates the device fingerprint, timestamp, nonce, request path, and exact request-body hash before accepting signed operations.

Implemented routes:

- `GET /health`: environment-specific health response (Staging, Disposable, or Production).
- `POST /v1/devices/enroll`: verifies proof of possession and registers a device as pending owner verification; it does not activate the device.
- `POST /v1/devices/approve`: ADMIN-session-only approval of another pending device; the target becomes active but receives no bearer token from the approving device.
- `POST /v1/devices/revoke`: ADMIN-session-only revocation of another device; revokes only sessions belonging to that target device.
- `POST /v1/auth/bootstrap`: consumes a one-time owner bootstrap code and creates the initial ADMIN principal.
- `POST /v1/auth/login`, `GET /v1/auth/session`, and `POST /v1/auth/logout`: signed device-bound session lifecycle.
- `POST /v1/security/verify`: verifies the signed device request and consumes its nonce.
- `POST /v1/sync/push`, `POST /v1/sync/pull`, and `POST /v1/sync/bootstrap`: authenticated sync protocol routes.

The `security_audit_events` table is an append-only SHA-256 chain separate from `sync_events`; SQLite triggers reject stale chain heads, forks, updates, and deletes. Bootstrap completion, device approval, and device revocation append audit events in the same D1 batch as their state changes. The push handler includes server-side SALE, TRANSFER, and DEBT_PAYMENT processing, with idempotency and store authorization enforced by the Worker and D1 constraints. Prices and totals are derived from server-side records rather than trusted from the client.

## Readiness and verification status

The authenticated Disposable D1 round-trip completed successfully in GitHub Actions run [#48467046373](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/actions/runs/48467046373). The run verified the exact disposable database identity and migrations, temporary ADMIN quarantine/bootstrap and login, authenticated SALE with replay, TRANSFER, DEBT_PAYMENT, PULL, business-state/idempotency read-back, scoped fixture cleanup, immutable audit-anchor preservation, and post-cleanup audit-chain/foreign-key checks. The disposable database itself was preserved.

This result validates the isolated Disposable D1 workflow only. It does not mean the protected main staging D1 was modified, migrated, or bootstrapped, and it does not authorize main-staging writes or Worker deployment. Those operations remain separately gated by their own explicit approvals and protected workflows.

The database schema is defined by ten reviewed migrations (0001–0010). The protected Staging migration workflow applies pending migration 0010 to the approved Staging D1 after its backup and preflight gates pass. The disposable round-trip workflow is a separate test surface; it must use the migration set explicitly pinned by its own workflow and must not be treated as evidence that the main staging D1 has been modified. After authenticated business/sync read-back, the runner deletes only generated fixture rows listed in its explicit table/column allowlist, using bound identifier values and child-first ordering, then verifies zero residual fixture rows. It preserves immutable `security_audit_events` and their referenced `auth_principals`, `device_registry`, and `owner_bootstrap` anchors; it verifies the complete SHA-256 audit chain and `PRAGMA foreign_key_check` both before and after cleanup. Pre-existing rows, historical ADMIN quarantine evidence, and unrelated expired-bootstrap records are not deleted. The workflow preserves the specifically confirmed `faneva-v2-disposable-*` D1 database itself; it never deletes the database and never targets the main `faneva-v2-staging-db`.

The live workflow requires exact disposable database name/UUID confirmations, `allow_live_writes=YES`, and the separate `allow_disposable_admin_bootstrap=YES` approval. That temporary ADMIN exists only in the disposable D1 and is not authorization to bootstrap an ADMIN in the main staging D1.

## Wrangler configuration

`wrangler.toml` pins the approved V2 Staging Worker and Staging D1 name. `wrangler.production.toml` separately pins `faneva-v2-production-api` and `faneva-v2-production-db`, enables its dedicated `workers.dev` endpoint, disables preview URLs, and keeps Production maintenance mode enabled. The Production D1 UUID remains a placeholder until the isolated database is created and its UUID independently verified. Its D1 UUID is intentionally a placeholder until a separately authorized Production D1 is created and its identity is independently verified. The Production config must never reuse the Staging or Disposable D1. Do not run `wrangler deploy` as part of offline checks.

## Staging migration and first ADMIN bootstrap

The protected manual workflow `staging-d1-apply-migrations.yml` requires the encrypted backup artifact run ID and the exact confirmation phrase before applying pending migration 0010. It rechecks the D1 UUID and live Worker `DB` binding, verifies the encrypted backup and migration baseline 0001–0009, applies only 0010, and verifies all ten migrations. It does not create an ADMIN principal. The separate manual workflow `staging-worker-deploy.yml` requires its own confirmation, verifies all ten applied migrations, deploys only the pinned staging Worker, and checks the staging health endpoint. The deployment token also needs Workers Scripts Write permission.

The encrypted D1 backup export uses `CLOUDFLARE_API_TOKEN` with D1 Write permission only: Cloudflare's D1 export endpoint requires D1 Write even though the workflow does not change application rows. Read-only metadata and SQL checks use `CLOUDFLARE_D1_READ_TOKEN`; Worker binding inspection uses `CLOUDFLARE_WORKER_READ_TOKEN`. After migrations and Worker deployment, issue the one-time owner code from a trusted interactive terminal with Node.js 22. Use `CLOUDFLARE_API_TOKEN` with D1 Write permission only, and `CLOUDFLARE_WORKER_READ_TOKEN` with Workers Scripts Read permission only. Set both tokens plus `CLOUDFLARE_ACCOUNT_ID` and `FANEVA_V2_STAGING_D1_ID`, then run `node scripts/issue-owner-bootstrap.mjs`. The script requires an interactive confirmation, verifies the exact staging D1 and Worker binding, stores only the SHA-256 digest, and prints the raw 256-bit code once. Use it immediately in the Android 1 owner-bootstrap flow; never put it in GitHub, chat, logs, or source files.

## Offline verification

From this directory:

```sh
npm install --legacy-peer-deps --no-audit --no-fund
npm run typecheck
npm test
npm run test:business-d1
python scripts/test-migrations.py
python scripts/test_business_migration.py
python scripts/test_atomic_sale_rollback.py
python scripts/test_atomic_transfer_debt.py
python scripts/test_sync_pull_contract.py
```

These tests run locally/inside CI and do not connect to a Cloudflare D1 resource. The live Disposable D1 runner is a separate workflow with exact target identity confirmation and scoped fixture cleanup.
