# FANEVA SYSTEM V2 — Production Release Candidate Plan

Status: preparation only. No Production Cloudflare resources have been created or changed.

## Scope and isolation

- Base branch: `feature/product-edit-delete`.
- Candidate branch: `production-candidate-2026-12-15`.
- Disposable remains a test environment and is not promoted as a database.
- Main Staging remains unchanged.
- V1 APK, V1 Worker, and V1 data are out of scope and must never be connected or modified.
- This branch must not deploy to Cloudflare Production or write to any D1 database.

## Verified evidence

- Disposable Worker/D1 health, readiness, migration, sync and Android APK workflows have successful recorded runs.
- The Android artifacts cited so far are Debug APKs; they are not signed Production Release APK evidence.
- The Disposable workflow overrides Worker name and D1 binding but inherits the Staging environment variable from the shared Wrangler configuration. Therefore it does not prove Production-mode behavior.

## Blocking work before Production

1. Generalize Worker environment handling safely:
   - explicit supported environment values;
   - fail-closed rejection of unknown values;
   - distinct Production Worker name, D1 binding and vars;
   - no implicit fallback to Staging or Disposable;
   - Production routes and readiness checks tested independently.
2. Android Production build isolation:
   - immutable HTTPS Production API endpoint at build time;
   - no user-editable Staging URL in Production;
   - remove Disposable diagnostics and demo reset controls from Production UI;
   - ensure demo seed/reset paths cannot execute in Production;
   - create a dedicated signed Release variant using protected signing secrets.
3. Authorization and data-safety tests:
   - ADMIN / GERANT / VENDEUR permission matrix;
   - store-grant enforcement for every mutation and readback;
   - vendor redaction for purchase price, margins and customer debt;
   - credit sale, stock mutation, transfer and debt-payment invariants;
   - nonce/replay, session expiry/revocation, device revocation and login throttling.
4. Database readiness:
   - apply and verify migrations against a fresh isolated test database;
   - confirm no demo/test principals or business records are seeded into Production;
   - backup and restore rehearsal with integrity verification;
   - document the initial ADMIN bootstrap and recovery process without embedding secrets in source.
5. Release verification:
   - CI build and unit/integration tests;
   - signed APK signature and package/version verification;
   - install/login/sync smoke test against an isolated Production-like test environment;
   - rollback and incident-response procedure.

## Current confirmed blockers

- Worker source and Wrangler configuration are Staging-specific.
- Disposable success does not establish Production environment behavior.
- Existing Android build evidence is Debug, not a stable signed Release artifact.
- App settings include Staging URL configuration and Disposable diagnostics.
- A demo reset action remains reachable in the app code. Although the repository guard refuses reset when user data or pending sync operations exist, the action must be excluded from Production builds and demo seeding must be disabled there.

## Change-control gates

- No Production D1 creation, Worker deployment, migration, bootstrap, or write is authorized by this preparation plan.
- No Main Staging or Disposable data changes are in scope.
- Production resource creation/deployment requires a separate explicit go-ahead after review of the candidate diff, tests, backup plan, and resource identities.


## Worker and authorization audit — 2026-12-15

Read-only review of the candidate branch source and test definitions:

- `src/index.ts` gates health, readiness, and all API routes on `FANEVA_ENVIRONMENT === "staging"`. Readiness checks D1 connectivity and migrations `0001`–`0010`. Production support must be introduced deliberately; changing only the Wrangler variable would make the Worker unavailable.
- `wrangler.toml` names the Staging Worker and Staging D1 binding. No Production binding is present.
- Auth implementation binds sessions to an ACTIVE device and principal, checks device key version, enforces expiry/revocation, and uses signed device requests plus nonce replay protection.
- Sync implementation derives store grants from server-side D1 records. It blocks VENDEUR product/customer/stock writes, limits customer-account changes and debt payments to ADMIN, and enforces both endpoint grants for transfers. Vendor event redaction removes product purchase price and credit-sale customer/debt fields.
- The D1 integration suite contains explicit cases for credit sale atomicity, transfers, debt-payment ADMIN-only policy, per-store customer debt isolation, store-grant combinations, revoked/expired sessions, replay/idempotency, and mutation readback disclosure. The suite is separate from the default `npm test`; the repository's `npm run test:staging-deploy` includes both the standard suite and `test:business-d1`.
- Tests and integration fixtures currently invoke the Worker with `FANEVA_ENVIRONMENT: "staging"`. They are useful authorization/ledger evidence, but do not yet exercise Production-mode routing/readiness.
- The standalone Pull scope test currently has a narrow GERANT customer-account visibility case; broader role/store behavior is exercised in the D1 integration suite.

### Next implementation boundary

The next code change should be a small, reviewed Worker environment refactor plus environment-specific tests. It must preserve the current Staging behavior exactly, reject unknown environment values, and require a Production-only explicit configuration/binding. Do not create a Production D1 or Worker, deploy, run migrations, or bootstrap an ADMIN as part of that code change.
