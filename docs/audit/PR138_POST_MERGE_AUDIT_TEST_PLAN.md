# PR #138 Post-Merge Audit Closure Test Plan

Baseline under review: `f90757f9e6b29f6c16b09bcd50e8c9192c5eb5ab`
Working branch: `test/pr138-audit-coverage`

## Scope and safety
- Test and CI configuration changes only; no FANEVA SYSTEM V1 source, APK, or data.
- Worker integration tests use the repository's local/in-memory D1 test harness.
- No Cloudflare deployment, remote D1 write, bootstrap, or live credential use.
- Every implementation/documentation commit must be followed by fresh Android Build, Worker Security, Migration, and Offline Audit checks on one identical PR head SHA.

## S01-S15 store-grant matrix and evidence

| ID | Principal grants | Read assertions | Write / business assertions | Current evidence |
|---|---|---|---|---|
| S01 | A1 | A1=200; A2-A5=403 | STOCK write A1=APPLIED; A2-A5=STORE_ACCESS_DENIED | Worker D1 integration tests |
| S02 | A2 | A2=200; A1,A3-A5=403 | STOCK write A2=APPLIED; other stores denied | Worker D1 integration tests |
| S03 | A3 | A3=200; A1,A2,A4,A5=403 | STOCK write A3=APPLIED; other stores denied | Worker D1 integration tests |
| S04 | A4 | A4=200; A1-A3,A5=403 | STOCK write A4=APPLIED; other stores denied | Worker D1 integration tests |
| S05 | A5 | A5=200; A1-A4=403 | STOCK write A5=APPLIED; other stores denied | Worker D1 integration tests |
| S06 | A1,A2 | Both=200; A3-A5=403 | STOCK writes A1/A2 applied; A3-A5 denied | Worker D1 integration tests |
| S07 | A1,A3,A5 | Only granted stores=200 | STOCK writes only A1/A3/A5 applied | Worker D1 integration tests |
| S08 | A1-A5 | All valid stores=200 | STOCK writes A1-A5 applied | Worker D1 integration tests |
| S09 | none | Pull fails closed with 403 / STORE_SCOPE_INVALID | No write assertion in this case | Worker D1 integration tests |
| S10 | invalid A6 | Not applicable | DB rejects A6 grant insertion | Worker D1 integration tests |
| S11 | A1 | N/A | A1-to-A2 transfer rejected because destination is ungranted | Worker D1 integration tests |
| S12 | A1,A2 | N/A | Transfer allowed; source/destination stock and event projections checked | Worker D1 integration tests |
| S13 | A2 | N/A | A1-to-A2 transfer rejected because source is ungranted | Worker D1 integration tests |
| S14 | A1 and A2 | N/A | Same customer's balances/credit limits isolated by customerId + storeId; A1 payment does not change A2 | Worker D1 integration tests |
| S15 | A1,A2 then A2 only | A1 initially=200; after revoke=403; A2 remains=200 | Revocation enforced on next server request | Worker D1 integration tests |

The S01-S08 write assertion is specifically for store-scoped STOCK mutations. It does not claim to exercise every mutation type or ADMIN-only CUSTOMER_ACCOUNT policy for every grant combination.

## Generic sync replay and optimistic concurrency

The Worker D1 integration test covers PRODUCT, CUSTOMER, CUSTOMER_ACCOUNT, and STOCK:
- first write applies at expectedVersion 1 and returns version 2;
- identical key and identical payload returns the stored applied result with replayed=true;
- identical key with a changed payload returns REJECTED / IDEMPOTENCY_KEY_REUSED;
- a new idempotency key with stale expectedVersion returns CONFLICT / VERSION_CONFLICT;
- the STOCK row remains at the successfully applied quantity/version after the stale write.

The suite does not currently claim a dedicated concurrent-race test for each generic entity type. The explicit concurrent duplicate request test is for SALE. Additional generic concurrent-race coverage remains a future gap unless separately evidenced by another test.

## Business handler replay/conflict coverage

- SALE: successful replay, changed-payload idempotency-key reuse rejection, rejected-outcome replay, and concurrent duplicate requests producing one business effect.
- TRANSFER: successful replay, changed-payload rejection, one transfer row and one stock movement effect; both endpoint grants required.
- DEBT_PAYMENT: successful replay, changed-payload rejection, one payment row and one ledger effect; ADMIN-only policy enforced.
- D1 business tests also cover customer-store account isolation and atomic rejection of a credit sale when the in-batch credit guard detects a concurrent limit overrun.

## Android Push/Pull evidence

In `WorkerV1SyncCoordinatorTest.kt`:
- Push obtains expectedVersion from RemoteEntityServerVersionDao for PRODUCT, CUSTOMER, CUSTOMER_ACCOUNT and STOCK.
- Successful fake Worker ACK returns expectedVersion+1; the corresponding local server-version rows are checked.
- Existing store-scoped rows with no known server version fail closed and are not pushed.
- New store-scoped rows can be pushed at version zero.
- The ACK-followed-by-Pull test checks the starting cursor, applied server version, Pull cursor and final updated cursor.
- Bootstrap starts at cursor zero so the first Pull replays history.

This coordinator test uses fake Push/Pull gateways. It is not, by itself, evidence of a real Worker/Android end-to-end round trip. Room applier rollback/replay behavior must be attributed to the dedicated Room applier tests and their CI output, not inferred from the coordinator test.

## CI SHA-coherence requirements

The four required named jobs are:
1. Android Build (unit tests + debug APK)
2. Worker Security (typecheck, Worker tests, D1-backed local integration, migration invariants)
3. Migration (Room/Auth migration tests)
4. Offline Audit (offline read-only safety and local invariant tests)

All four must have terminal SUCCESS conclusions for the same exact PR head SHA. Record the workflow run ID, job/check name, conclusion and head SHA. A workflow_dispatch run alone is insufficient unless its recorded head_sha equals the audited commit SHA.

## Exit criteria
- S01-S15 assertions above pass, with each row's exact scope respected.
- Generic replay, changed-payload and stale-version assertions pass for all four generic entity types.
- Business handler replay/conflict assertions pass for SALE, TRANSFER and DEBT_PAYMENT.
- Android coordinator and Room applier tests pass; no claim of physical-device validation is made by CI.
- All four required CI jobs are SUCCESS for one identical SHA.
- Final read-only review confirms no V1 paths changed and no deployment/live D1 action occurred.
- Any remaining coverage limitation is explicitly recorded rather than represented as passing.
