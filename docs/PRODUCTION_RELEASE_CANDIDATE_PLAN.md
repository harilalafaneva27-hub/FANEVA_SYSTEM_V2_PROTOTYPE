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

## Follow-up source audit — 2026-12-15

### Worker runtime and tests
- `src/index.ts` rejects every non-`staging` environment with `STAGING_ENVIRONMENT_REQUIRED` (HTTP 503), including `production`.
- `/health` and `/ready` return staging-specific service names and error codes. Readiness currently requires migrations `0001`–`0010`.
- `test/worker.integration.test.ts` explicitly asserts that `FANEVA_ENVIRONMENT=production` is rejected. A Production refactor therefore requires replacing the staging-only contract with explicit, tested environment configuration; do not simply change the variable value.
- Worker tests already cover signed device requests, replay prevention, auth/session state, migration readiness, sync scope/readback, vendor redaction, business mutation validation, transfer store grants, and ADMIN-only debt payment. Extend with Production-specific route/configuration and full role/store matrix tests.

### Disposable workflow caveat
- `.github/workflows/disposable-worker-sync-preview.yml` derives its generated Wrangler config from `wrangler.toml`, changing Worker name and D1 name/UUID but not overriding `FANEVA_ENVIRONMENT = "staging"`.
- Disposable runtime success therefore proves isolated Worker/D1 connectivity and staging-mode behavior, not Production-mode behavior.

### Android release blockers
- `app/build.gradle.kts` currently defines a single application configuration and reads the Worker origin from generic Gradle property/environment variables. It validates HTTPS and explicit sync opt-in, but does not pin a Production origin.
- `SettingsScreen.kt` exposes editable Staging Worker URL, Disposable diagnostic actions, Room fixture readback, and demo reset UI. These must not ship in the Production variant.
- `FanevaViewModel.kt` retains Staging URL mutation, Disposable probe, and demo reset entry points. Production build must make these paths unreachable or compile them out, not merely hide buttons.
- Disposable APK workflow builds `assembleDebug`, signs with a debug key (possibly temporary), and warns that it may not update a previously installed APK. Production requires `assembleRelease`, a stable protected signing key, signature verification, artifact SHA-256, and install/update verification.

### Next implementation gates (pre-deployment only)
1. Design explicit Worker environment configuration for staging/disposable/production, with strict fail-closed validation and environment-specific service identifiers, readiness responses, maintenance flags, and D1 migration checks.
2. Add tests proving environment mismatch, missing/invalid Production config, and forbidden cross-environment bindings fail closed.
3. Add an Android Production build variant with immutable HTTPS API origin; exclude Staging URL editing, Disposable probes/readback, demo reset, and demo seeding from that variant.
4. Add Production release workflow that runs Worker and Android test suites, builds signed Release APK, verifies signing certificate and APK hash, and uploads a protected artifact.
5. Define a new empty Production D1 schema rollout, backup/restore and rollback plan. No Production resources, migrations, bootstrap, data writes, or deployment until separately approved.

## Production runtime implementation progress — 2026-12-15

A first isolated runtime change has been committed on `production-candidate-2026-12-15`:

- Worker runtime now recognizes only the exact environment values `staging`, `disposable`, and `production`; unknown/missing values fail closed before route handling.
- Health/readiness responses use the selected environment identity.
- Maintenance flags are separate per environment: `FANEVA_STAGING_MAINTENANCE_MODE`, `FANEVA_DISPOSABLE_MAINTENANCE_MODE`, and `FANEVA_PRODUCTION_MAINTENANCE_MODE`.
- The existing Staging response identifiers and maintenance behavior are retained.
- Integration tests now cover Production readiness identity, Disposable identity, unsupported/missing environment values, and Production maintenance blocking.
- The Worker security-test workflow includes the candidate branch in its push trigger.

Verification update — GitHub Actions run #49431289154 (workflow run #785) completed with conclusion SUCCESS on this candidate branch. The `worker-security` job passed all listed steps, including TypeScript typecheck, Worker unit/integration tests, D1-backed business handler integration tests, Disposable runner safety tests, migration/export comparison tests, and business migration regression tests. This is CI evidence for the candidate commit; it is not a Production deployment, Production D1 validation, Android Release build, signed APK, or live Production smoke test.

No Wrangler configuration, Cloudflare resource, D1 database, migration, ADMIN bootstrap, or deployment was changed or executed by this work.


## Android Production isolation audit — 2026-12-15

Read-only audit of the Android candidate identified these release blockers:

- The app currently has one Android build configuration; there is no dedicated Production product flavor or immutable Production origin.
- `SettingsScreen.kt` exposes editable Staging Worker URL, Disposable conflict/rejection diagnostics, Disposable Room fixture readback, and demo reset UI.
- `FanevaViewModel.kt` exposes the corresponding Staging URL update, Disposable probe, and demo reset methods.
- `MainActivity.kt` builds Worker auth and sync clients from `BuildConfig.WORKER_BASE_URL`; Production must provide one fixed HTTPS origin and must not inherit a Staging/Disposable property.
- `FanevaDatabaseCallback` seeds demo records only when Worker sync is disabled, which is the intended first-install distinction. However, the explicit repository reset method previously lacked the same Worker-build guard.

### Safety hardening committed

- `FanevaRepository.resetDatabase()` now refuses to seed demo fixtures whenever `BuildConfig.WORKER_SYNC_ENABLED` is true, returning `DEMO_RESET_DISABLED_FOR_WORKER_BUILDS`. This is a defensive repository-level guard, not merely a UI hide.
- The standard Android build workflow now includes `production-candidate-2026-12-15` in its push trigger so Android tests/builds can run on this candidate branch.

### Remaining Android release gates

1. Add a distinct Production build configuration that accepts only a separately supplied Production HTTPS origin and rejects Staging/Disposable hosts. Until the Production Worker hostname exists, Release must fail closed rather than fall back.
2. Remove Staging URL editing, Disposable probe/readback, and demo reset controls from the Production UI and make their entry points unreachable from Production.
3. Add tests for Production origin validation and demo-seed/reset prohibition.
4. Build `assembleRelease` with a persistent protected signing key; verify APK signer certificate, SHA-256, package/version metadata, and update compatibility.
5. Run the Android candidate workflow and inspect its actual job results. A Worker CI pass does not substitute for Android CI.

No Production Worker/D1 was created, configured, migrated, bootstrapped, or deployed. Main Staging, Disposable, and V1 remain outside scope.


## Android Production isolation — 2026-12-15

- Added explicit `FANEVA_BUILD_ENVIRONMENT` selection with supported values
  `development`, `staging`, `disposable`, and `production`.
- Production resolves its Worker origin only from
  `FANEVA_PRODUCTION_WORKER_BASE_URL`; it does not inherit the Staging/Disposable
  `FANEVA_WORKER_BASE_URL` property.
- Production Gradle configuration fails closed unless sync is enabled, a clean
  HTTPS origin is supplied, and the hostname does not contain
  `staging`, `disposable`, or `preview`.
- Added `BuildConfig.APP_ENVIRONMENT` and
  `BuildConfig.IS_PRODUCTION_BUILD` for runtime UI/data-path isolation.
- Production Settings hides editable Staging URL controls, Disposable
  diagnostics/readback, and demo reset UI. ViewModel methods independently
  reject those operations in Production; repository reset remains blocked for
  all Worker-enabled builds.
- Android CI now checks missing Production origin rejection, Staging origin
  rejection, and compilation with a synthetic `.invalid` Production hostname.
  This is a configuration-only CI check; it is not a live Worker endpoint.
- No Production D1/Worker was created, no Production migration/bootstrap/deploy
  was performed, and Main Staging plus all V1 resources remain untouched.
- Remaining gates: CI must pass on this exact candidate commit; configure a
  protected Production signing environment and verify a signed Release APK;
  complete Production Worker/D1 provisioning and backup/migration/bootstrap
  only after separate explicit approvals.

## Protected Android Production Release workflow — 2026-12-15

- Added `.github/workflows/android-production-release.yml` on the candidate branch.
- It is manual-dispatch only and refuses to run unless dispatched from
  `production-candidate-2026-12-15`.
- It requires the GitHub Environment `production-release`, a separately
  provisioned Production HTTPS Worker origin supplied at dispatch, and
  protected environment secrets:
  `ANDROID_RELEASE_KEYSTORE_BASE64`,
  `ANDROID_RELEASE_STORE_PASSWORD`, and
  `ANDROID_RELEASE_KEY_PASSWORD`.
- The release signing alias is fixed as `upload`, matching the existing
  Gradle signing configuration. The workflow checks that alias exists before
  building; no signing material is written to the repository or logged.
- It runs Android unit tests, builds `:app:assembleRelease` with
  `FANEVA_BUILD_ENVIRONMENT=production` and sync explicitly enabled, verifies
  the APK signature with `apksigner`, calculates SHA-256, and uploads the APK
  plus checksum as a 30-day artifact.
- It does not deploy a Worker, create or modify a D1 database, run migrations,
  bootstrap an ADMIN, or modify Main Staging, Disposable, or V1.
- The workflow has not been dispatched: the Production Worker origin and
  protected signing secrets are not yet confirmed/provisioned. Therefore no
  signed Production APK has been produced or verified yet.
- Before first dispatch, create/configure the GitHub Environment
  `production-release` with required reviewers and the three secrets above.
  Do not send secret values in chat. The actual Production Worker hostname must
  exist and be independently verified; do not use a placeholder or test URL.
