# Android–Worker DTO and UUID Contract Audit

Branch: `fix/android-worker-contract-auth-alignment`

Status: **BLOCKED — contract mapping is not safe to wire into HTTP yet.**

This audit is read-only with respect to staging services. It does not change Room data, deploy the Worker, or write to D1.

## 1. Worker v1 push envelope

The Worker accepts:

```json
{
  "protocolVersion": 1,
  "mutations": [
    {
      "mutationId": "UUID",
      "idempotencyKey": "UUID",
      "entityType": "SALE | TRANSFER | DEBT_PAYMENT | PRODUCT | CUSTOMER | STOCK",
      "action": "CREATE | UPSERT | SET",
      "entityId": "UUID",
      "expectedVersion": 0,
      "storeId": "A1",
      "payload": {}
    }
  ]
}
```

The response is `{ "protocolVersion": 1, "results": [...] }`. Each result is correlated by `idempotencyKey`, with status `APPLIED`, `REJECTED`, or `CONFLICT`. This is not the existing Android ACK-ID response model.

For business mutations:
- `SALE`: `action=CREATE`, `expectedVersion=0`, UUID sale `entityId`, UUID `idempotencyKey`, `storeId`; payload contains `saleNumber`, `saleType`, UUID-or-null `customerId`, integer `paidMga`, `paymentMethod`, and `items[{productId: UUID, quantity}]`.
- `TRANSFER`: UUID transfer `entityId`, UUID `idempotencyKey`, `storeId=fromStoreId`; payload contains UUID `productId`, `fromStoreId`, `toStoreId`, `quantity`, optional `reason`.
- `DEBT_PAYMENT`: UUID payment `entityId`, UUID `idempotencyKey`, `storeId`; payload contains UUID `customerId`, positive integer `amountMga`, `paymentMethod`, optional `note`.

Worker generic PRODUCT/CUSTOMER mutations also require UUID `entityId` and UUID `idempotencyKey`; PRODUCT/CUSTOMER payloads have strict server-defined field names and integer MGA values. STOCK requires a UUID product `entityId`, store scope, and `payload.productId` equal to that UUID.

## 2. Current Android outbox mismatches

Inspected:
- `app/src/main/java/com/example/data/repository/SyncRepository.kt`
- `app/src/main/java/com/example/data/repository/FanevaRepository.kt`
- `app/src/main/java/com/example/data/local/entity/Entities.kt`

Current Android DTO is protocol v2 with `operations[]`, `payloadJson` string and an ACK-ID response. The Worker is protocol v1 with `mutations[]`, object `payload`, and per-result status/idempotency keys.

Current outbox producers:
- SALE already creates UUID sale IDs, UUID mutation IDs and (by default) UUID idempotency keys. However the payload uses `customerId: Long?`, item `productId: Long`, and includes client totals/fields the Worker deliberately does not accept. It also omits the Worker-required envelope `entityId` and `storeId`.
- TRANSFER creates UUID mutation IDs and UUID idempotency keys, but its payload uses a local numeric `productId` and includes local-only fields (`transferId`, `movementNumber`, `productName`, `operator`, timestamp). It omits the Worker envelope `entityId` and `storeId`.
- DEBT_PAYMENT uses a UUID payment ID/idempotency key and UUID mutation ID, but its payload has numeric `customerId`, `amountPaid`, `newDebt`, `operator`, and receipt fields rather than the Worker contract's `customerId` UUID, `amountMga`, and `note`; envelope `entityId` and `storeId` are absent.
- CUSTOMER and PRODUCT use Room auto-increment `Long` IDs and idempotency keys `CUST-$id` / `PRD-$id`, which are not UUIDs. Their payloads also use local field names and numeric IDs.
- Room `ProductEntity` and `CustomerEntity` have no durable server UUID field or identity mapping table. Their primary keys are local auto-increment integers.

## 3. UUID decision — required before adapter can send mutations

Do **not** manufacture a new random UUID at send time for a product/customer or related reference. It would not be stable across retries or devices and could create duplicate server entities.

The implementation needs a durable local-to-server identity mapping for products and customers, populated from the server bootstrap/pull path and retained across app restarts. New local entities need one stable UUID assigned once and persisted before their outbox mutation is committed. Existing numeric local IDs must be resolved through that mapping; if no mapping exists, the adapter must fail closed and leave the outbox item retryable/unsent.

For each business mutation, persist its UUID `mutationId`, UUID `idempotencyKey`, UUID `entityId`, and referenced product/customer server UUIDs in the durable outbox record (or an equally durable identity mapping). Reuse the exact same values on every retry. Never derive the server identity from a mutable display name, price, or timestamp.

The server bootstrap/pull adapter must preserve Worker UUIDs when materializing products/customers locally. This requires a reviewed Room schema/migration and DAO transaction design; a transient in-memory map is insufficient.

## 4. Required implementation sequence

1. Define and test strict Worker v1 DTOs and a pure adapter that rejects missing/invalid UUID mappings and unsupported payload fields.
2. Design the durable UUID mapping and Room migration, including import/bootstrap behavior for existing local rows.
3. Update all outbox producers atomically so the outbox contains the exact Worker envelope identity and canonical payload; preserve UUIDs on retry.
4. Add Worker contract fixtures/tests for SALE, TRANSFER, DEBT_PAYMENT, PRODUCT, CUSTOMER, and STOCK, including invalid IDs and idempotent replay.
5. Integrate the signed HTTP client only after the adapter can produce a complete valid v1 request.
6. Validate result correlation by `idempotencyKey`; do not mark an operation synced unless its matching result is `APPLIED`. Treat `REJECTED` and `CONFLICT` as terminal/business outcomes requiring explicit handling, and keep transport/unknown outcomes retryable. Cursor advancement must follow the Worker pull contract, not a push-only ACK shortcut.

## 5. Explicit exclusions

- No V1/legacy application or data changes.
- No Cloudflare Worker deployment.
- No staging D1 writes, bootstrap, migrations, or roundtrip.
- No Android sync request is sent while identity mappings or auth/session credentials are incomplete.
- Keep PR #138 Draft until implementation and CI validate the full contract.
