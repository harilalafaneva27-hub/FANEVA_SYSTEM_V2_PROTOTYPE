# FANEVA SYSTEM V2 — Production Worker Environment Contract

Status: design/acceptance contract only. This document does not authorize Cloudflare resource creation, D1 writes, migrations, bootstrap, or deployment.

## 1. Environment identity

The Worker runtime must accept only the exact values `staging`, `disposable`, and `production`. Missing, empty, misspelled, or unknown values must fail closed before any route or D1 operation.

Each environment has a distinct immutable deployment identity:

| Environment | Worker identity | D1 identity | API origin |
|---|---|---|---|
| Staging | Existing Staging Worker | Existing Main Staging D1 | Existing Staging origin |
| Disposable | Existing Disposable Worker | Disposable D1 | Existing Disposable origin |
| Production | New Production Worker | New empty Production D1 | New Production origin |

No environment may silently fall back to another environment. The Production deployment must use a separate Wrangler configuration and workflow, not mutate or reuse the Staging/Disposable configuration files.

## 2. Runtime contract

- Preserve the existing Staging response body, status codes, maintenance behavior, and migration readiness behavior exactly.
- Add environment-specific service identifiers and error codes for Disposable and Production; never return a Staging service identifier from a Production deployment.
- Health/readiness must reject missing or unsupported environment configuration with HTTP 503.
- Readiness must verify D1 connectivity and the complete required migration set for the selected release.
- A Production maintenance switch must be independent of the Staging maintenance variable and must fail closed for all business/auth/sync routes while leaving only explicitly documented health/readiness probes available.
- Runtime code cannot safely infer the actual Cloudflare D1 database name/UUID from the D1 binding. Therefore, the deployment workflow must verify the exact D1 name, UUID, account, and Worker binding through Cloudflare metadata before deployment and again after deployment. Runtime variables are not a substitute for this external binding verification.

## 3. Production deployment preflight

Before any Production deployment is even considered, a protected manual workflow must:

1. Require an explicit confirmation phrase and a second exact confirmation of the Production D1 UUID.
2. Require the exact approved Cloudflare account ID, Worker name, D1 name, and D1 UUID; reject all Staging and Disposable identifiers.
3. Verify that the target Production D1 is newly created, empty of application data, and not either existing D1.
4. Verify the deployed Worker binding points to that exact Production D1.
5. Verify the reviewed migration manifest and checksums.
6. Verify an encrypted backup/export and tested restore procedure before schema changes.
7. Run Worker typecheck, unit tests, D1 integration tests, environment isolation tests, and migration source checks.
8. Apply migrations only after a separate explicit Production migration approval; verify every applied migration afterward.
9. Deploy only the Production Worker after a separate explicit deployment approval; verify /health and /ready against the Production origin.
10. Record commit SHA, workflow run ID, Worker version/deployment ID, D1 UUID, migration set, and artifact hashes.

The workflow must not accept arbitrary Worker names, D1 names, IDs, URLs, or environment values as free-form inputs.

## 4. Required automated tests

### Environment selection
- `staging` retains current health/readiness/API behavior.
- `disposable` returns only the Disposable service identity and uses the same explicitly configured migration contract.
- `production` returns only the Production service identity and production-specific maintenance state.
- Missing, empty, unsupported, and whitespace-padded environment values fail closed.
- A Production request cannot pass when configured as Staging or Disposable, and vice versa.
- No environment mismatch test may execute D1 writes.

### Readiness and maintenance
- Missing DB binding, failed DB probe, missing migration, and migration suffix normalization are covered for each environment.
- Production maintenance mode blocks every auth, device, security, and sync route; health/readiness remain read-only.
- Staging maintenance semantics and existing workflow assertions remain unchanged.

### Cross-environment isolation
- Generated Wrangler configs contain exactly one expected Worker name and D1 binding.
- Production config generation rejects Staging/Disposable D1 names and UUIDs.
- Staging/Disposable workflow templates remain byte-for-byte unchanged unless a separately reviewed compatibility fix is required.
- The Production workflow has no path that can deploy from a non-candidate branch or target a non-Production resource.

## 5. Explicit non-goals

- Do not promote or copy Disposable D1 data into Production.
- Do not connect V1 APK, V1 Worker, or V1 data.
- Do not change Main Staging or Disposable resources while preparing Production support.
- Do not create Production resources, run Production migrations, bootstrap the first ADMIN, or deploy Production as part of this design work.
