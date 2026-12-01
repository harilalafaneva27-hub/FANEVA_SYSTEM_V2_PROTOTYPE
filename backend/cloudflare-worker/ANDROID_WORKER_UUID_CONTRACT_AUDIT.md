# Android–Worker DTO and UUID Contract Audit

**Status: IMPLEMENTED IN THE PR; offline CI validated; live staging round-trip not performed.**

Branch: `fix/android-worker-contract-auth-alignment`  
Validated commit: `4453a7260b8c07ceca89a42e49d4cb862ed22f05`  
PR: [#138](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/pull/138) — OPEN / DRAFT

## 1. Worker v1 Push contract

Android now serializes the Worker envelope:
- `protocolVersion: 1`
- `mutations[]` with UUID mutation/idempotency/entity identifiers, entity type, action, expected version, store scope and structured object payload.
- Worker response rows are correlated by `idempotencyKey`, with APPLIED, REJECTED or CONFLICT outcomes.

`WorkerV1BusinessMutationAdapter` supports SALE, TRANSFER, DEBT_PAYMENT, PRODUCT, CUSTOMER, CUSTOMER_ACCOUNT and STOCK. It whitelists Worker-approved fields, rejects invalid UUIDs/stores/actions and rejects fractional, non-finite or unsafe MGA values. SALE line prices and totals are not trusted from the client; the Worker resolves prices from its authoritative business data.

## 2. Durable UUID mapping

Room has a durable `remote_entity_identities` mapping between local numeric IDs and server UUIDs:
- Bootstrap/Pull imports the exact server UUID.
- Locally created PRODUCT/CUSTOMER rows receive a stable UUID before their outbox mutation is committed.
- Related SALE/TRANSFER/DEBT_PAYMENT references are resolved through that mapping.
- Missing or orphaned mappings fail closed. No identity is inferred from a product code, customer name or mutable business field.
- Server-owned versions are stored separately and keyed by entity plus store where required.

## 3. Signed Push, Pull and Bootstrap

- Push and read transports require an unexpired encrypted Worker session.
- Every request signs the exact UTF-8 body bytes with the device P-256 key and sends the device proof headers plus Bearer token.
- HTTPS origin validation rejects embedded paths, query strings and fragments.
- Pull/Bootstrap validate protocol version, envelope shape, store grants, cursor and high-watermark.
- Bootstrap and each Pull page are applied transactionally in Room. UUID mapping, entity mutations, server versions and cursor are committed together.
- Bootstrap keeps the prior event cursor open; Pull replays transaction history that is not part of the master-data snapshot.
- Push response cursors are not used to skip Pull events.
- Unknown/missing/duplicate push results, unsupported Pull event types, out-of-scope stores and cursor/version regressions fail closed.

## 4. Role and store privacy

- The Worker filters customer/debt and transfer events from VENDEUR Pull responses and limits SALE events to the authenticated seller principal.
- Vendor product payloads omit purchase price; Android UI-facing projections also redact cached purchase prices and restrict sales to the signed-in seller.
- Customer accounts and debt are store-scoped by `(customerId, storeId)`.
- Android blocks local VENDEUR transfer execution and restricts debt-payment calls to ADMIN sessions with the relevant store grant. Worker authorization remains the final authority.

## 5. Offline verification

On commit `4453a7260b8c07ceca89a42e49d4cb862ed22f05`:
- [Android Build #710](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/actions/runs/46585089814) — SUCCESS.
- [Worker Security Tests](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/actions/runs/46585089859) — SUCCESS.
- [D1 Read-Only Audit Offline Validation](https://github.com/harilalafaneva27-hub/FANEVA_SYSTEM_V2_PROTOTYPE/actions/runs/46585089698) — SUCCESS.

Tests cover DTO validation, idempotency/result correlation, store scope, seller redaction, UUID/version mapping, Bootstrap/Pull transaction behavior, replay and cursor handling, and coordinator Push→Pull flow.

## 6. Remaining limitations and explicit exclusions

- These results establish offline contract and build correctness; they do not prove connectivity to the deployed staging Worker.
- The Worker origin must be explicitly configured and verified for the target APK.
- The disposable-D1 provisioning job was skipped. No live D1 was created, migrated or modified.
- No Worker deployment, owner bootstrap, live Push/Pull request or staging round-trip was performed.
- Legacy V1 APK and data remain outside this PR.
- PR #138 remains OPEN / DRAFT and is not merged.

### Historical baseline

The original sections below the current audit in earlier revisions documented the initial protocol-v2 mismatch and absent UUID/Pull integration. Those were pre-implementation findings and are superseded by the implementation status above.
