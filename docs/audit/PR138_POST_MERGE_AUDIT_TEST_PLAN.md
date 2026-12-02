# PR #138 Post-Merge Audit Closure Test Plan

Baseline under review: `f90757f9e6b29f6c16b09bcd50e8c9192c5eb5ab`
Working branch: `test/pr138-audit-coverage`

## Scope and safety
- Tests and CI configuration only; no production V1 source, APK, or data.
- Worker tests use in-memory/local D1 fixtures only.
- No Cloudflare deployment, remote D1 write, bootstrap, or live credential use.
- Every implementation commit must be followed by fresh Android, Worker Security, Migration, and Offline Audit runs against the exact same commit SHA.

## S01-S15 store-grant matrix

| ID | Principal grants | Operation / expected result | Coverage requirement |
|---|---|---|---|
| S01 | A1 | Read/write A1 allowed; A2-A5 denied | Explicit per-store positive and negative assertions |
| S02 | A2 | A2 allowed; A1,A3-A5 denied | Explicit per-store positive and negative assertions |
| S03 | A3 | A3 allowed; A1,A2,A4,A5 denied | Explicit per-store positive and negative assertions |
| S04 | A4 | A4 allowed; A1-A3,A5 denied | Explicit per-store positive and negative assertions |
| S05 | A5 | A5 allowed; A1-A4 denied | Explicit per-store positive and negative assertions |
| S06 | A1,A2 | Both allowed; A3-A5 denied | Multi-grant boundary |
| S07 | A1,A3,A5 | Only those stores allowed | Non-contiguous grant boundary |
| S08 | A1-A5 | All valid stores allowed | Full grant set |
| S09 | none | Fail closed; no business scope | Session/scope denial |
| S10 | invalid A6 | Grant creation or authorization rejected | Invalid store identifier |
| S11 | A1 | Transfer A1 -> A2 denied | Destination grant required |
| S12 | A1,A2 | Transfer A1 -> A2 permitted subject to business rules | Both endpoints authorized |
| S13 | A2 | Transfer A1 -> A2 denied | Source grant required |
| S14 | A1 and A2 | Customer account/debt balances isolated by customerId + storeId | No cross-store balance/read/write |
| S15 | A1 initially, then revoked | Existing session loses A1 access on next authorized request | Revocation is enforced server-side, not only in UI |

## Worker conflict/replay matrix

### Generic sync entities
For PRODUCT, CUSTOMER, CUSTOMER_ACCOUNT, and STOCK:
- first mutation with expectedVersion 0 applies once;
- identical idempotency key + identical canonical payload replays the stored result without a second business effect;
- identical key + changed payload returns IDEMPOTENCY_KEY_REUSED;
- stale expectedVersion returns VERSION_CONFLICT / CONFLICT and leaves data unchanged;
- two competing writes against one version cannot both apply;
- store-scoped entities reject missing or ungranted store scope;
- failed/rolled-back D1 batch does not persist a success idempotency record or partial business state.

### Business handlers
For SALE, TRANSFER, and DEBT_PAYMENT:
- identical key/payload replay does not duplicate sale, stock movement, transfer, or debt payment;
- changed payload with reused key is rejected;
- concurrent duplicate requests create one business effect;
- stale stock/debt state and insufficient grants fail without partial mutation;
- injected/observed infrastructure errors are not recorded as terminal business conflicts.

## Android Push/Pull matrix
- expectedVersion is sourced from RemoteEntityServerVersionDao for PRODUCT, CUSTOMER, CUSTOMER_ACCOUNT, STOCK;
- ACK updates local server version and outbox state atomically;
- repeated ACK/replayed response does not duplicate local application;
- Pull event application and cursor update share one Room transaction;
- unknown event, ungranted store, invalid version, and persistence failure roll back all changes and preserve cursor;
- duplicate/old Pull page is rejected or applied idempotently without cursor regression;
- bootstrap + first Pull preserve the historical replay/cursor contract;
- VENDEUR projection remains redacted and store/seller scoped.

## CI SHA-coherence requirements
The following four named checks must all report a terminal successful conclusion for the same commit SHA:
1. Android Build (unit tests + debug APK)
2. Worker Security (typecheck, Worker tests, D1-backed local integration, migration invariants)
3. Migration (Room/auth migration tests)
4. Offline Audit (offline read-only safety and local invariant tests)

Workflow triggers must include the working PR/base branch paths and avoid requiring live credentials or remote D1 mutations. A workflow_dispatch run alone is insufficient unless its recorded head_sha equals the audited commit SHA. Record workflow run ID, check-run name, conclusion, and head SHA.

## Exit criteria
- All S01-S15 assertions implemented and passing.
- Generic sync and business handler replay/conflict cases above implemented and passing, or explicitly marked as a justified non-applicable case with evidence.
- Android Push/Pull tests pass.
- Four required CI checks are SUCCESS for one identical SHA.
- Read-only final review confirms no V1 paths changed and no deployment/live D1 action occurred.
