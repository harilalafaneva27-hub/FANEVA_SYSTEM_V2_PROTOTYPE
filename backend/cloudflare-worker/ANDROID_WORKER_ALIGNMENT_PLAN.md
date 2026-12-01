# Android–Worker API and authentication alignment

**Current status (2026-12-01): implementation integrated; offline CI validated; live staging interoperability not yet exercised.**

Branch: `fix/android-worker-contract-auth-alignment`  
PR: [#138](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/pull/138) — OPEN / DRAFT  
Validated commit: `4453a7260b8c07ceca89a42e49d4cb862ed22f05`

## Implemented on this branch

### Authentication and request signing
- V2 authentication is server-authoritative; the local Room ADMIN/demo credential path is not accepted.
- Device enrollment, explicit first-owner bootstrap, login, startup session validation and logout are routed through the Worker-backed auth repository.
- The P-256 device key is held by Android Keystore. Push, Pull and Bootstrap use the same device identity, exact-body signature, proof headers and Bearer session.
- The opaque access token is stored encrypted with AES-GCM using an Android Keystore key.
- No Worker origin is hardcoded. `WORKER_BASE_URL` is empty unless explicitly supplied through the reviewed Gradle property/environment configuration.

### Protocol-v1 Push
- `WorkerV1BusinessMutationAdapter` creates the Worker `protocolVersion: 1 / mutations[]` envelope.
- Supported outbox types: SALE, TRANSFER, DEBT_PAYMENT, PRODUCT, CUSTOMER, CUSTOMER_ACCOUNT and STOCK.
- UUIDs are validated and reused from durable Room identity mappings; invalid/missing mappings fail closed.
- MGA values are validated as whole safe integers. SALE payloads omit client-supplied prices/totals; the Worker prices from D1.
- Results are correlated by idempotency key. Only APPLIED outcomes are marked SYNCED; REJECTED/CONFLICT remain failed and retryable/visible.
- Batches are capped at 50 and ordered by entity dependency.

### Bootstrap and Pull
- Signed Worker read transport validates protocol version, event envelope, page cursor and high-watermark.
- Bootstrap imports exact server UUIDs and master-data versions into Room.
- Bootstrap retains the prior event cursor so Pull can replay historical SALE, TRANSFER and DEBT_PAYMENT events; version guards prevent older master-data events from overwriting the newer bootstrap snapshot.
- Pull event mutations, UUID mappings, server versions and cursor advancement are applied in one Room transaction.
- Push response cursors are not committed directly. Only successfully applied Pull pages advance the local cursor.
- Cursor mismatch, unsupported events, invalid store scope, replay and version regression fail closed.

### Role and store scope
- Store grants come only from a validated Worker session.
- VENDEUR product projections redact cached purchase price; the seller sees only their own sales in granted stores.
- VENDEUR customer/debt and stock-movement projections are hidden. Local transfer execution is blocked for VENDEUR.
- Debt payment requires ADMIN and a store grant; Worker authorization remains authoritative.
- Customer accounts and debt are scoped by `(customerId, storeId)`.

## CI evidence on the validated commit

- [Android Build #710](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/actions/runs/46585089814) — SUCCESS (unit tests and Debug APK).
- [Worker Security Tests](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/actions/runs/46585089859) — SUCCESS.
- [D1 Read-Only Audit Offline Validation](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/actions/runs/46585089698) — SUCCESS.
- [Preview Deployment Hardening](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/actions/runs/46585089865) — SUCCESS.
- [PBKDF2 Runtime Diagnostic](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/actions/runs/46585089688) — SUCCESS.
- The disposable-D1 provisioning job was **SKIPPED**. The successful workflow validated the provisioning script only; it did not create or modify D1.

The Android tests include protocol routing/fail-closed behavior, seller redaction and own-sales scope, bootstrap UUID/version mapping, Pull transaction/cursor behavior, replay, store scope, and Push→Pull orchestration.

## Remaining release gates

1. Complete the final read-only review of the full PR diff and resolve any remaining code/documentation inconsistencies.
2. Configure and verify the intended Worker HTTPS origin for the target build. An empty origin intentionally disables network actions.
3. Perform a real staging Push/Pull round-trip only after separate explicit authorization for that exact operation and target.
4. Install and test the V2 APK on the Huawei Mate 10. Do not replace or modify the Legacy V1 APK or its data.

No Worker deployment, owner bootstrap, live Worker request, live D1 read/write, or staging round-trip was performed for this validation. PR #138 remains OPEN / DRAFT and is not merged.

## Historical audit notes

Earlier sections of this document were superseded by the implementation above. The original findings about protocol-v2 DTO mismatch, absent Android Pull/Bootstrap, local authentication and missing UUID mapping describe the pre-integration baseline, not the current PR head. Retain the Git history for those findings rather than treating them as current blockers.
