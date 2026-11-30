# Android–Worker API and authentication alignment

Status: draft implementation plan. This document does not claim that Android is currently interoperable with the staging Worker.

## Scope and safety boundary

- Align the Android V2 client with the Cloudflare Worker V2 contract.
- Keep all validation local/offline in CI and test harnesses.
- Do not deploy the Worker, call Cloudflare APIs, mutate any D1 database, issue an owner bootstrap code, or run a live staging round-trip in this PR.
- Do not modify, connect, or migrate the Legacy V1 APK or its data.
- Keep staging activation behind the existing explicit authorization and readiness gate.

## Confirmed contract differences to resolve

1. Android's current sync request model in `SyncRepository.kt` serializes `protocolVersion=2`, `operations[]`, and `payloadJson` as a JSON string. Worker `sync.ts` validates a protocol-v1 `mutations[]` envelope with a structured `payload` object. These must be reconciled to one versioned wire contract; do not merely rename fields without validating semantic mappings.
2. Worker sync routes require a device proof (P-256 signature over method, path, timestamp, nonce, device ID, and exact body hash) and a device-bound Bearer session. The Android sync HTTP client currently sends only JSON and an Accept header. Android must use a private key held by Android Keystore and must not transmit the private key.
3. Worker Push returns per-mutation `results[]`; Android currently consumes `acknowledgedMutationIds`, `rejectedMutationIds`, and `nextCursor`. The adapter must map each mutation outcome deterministically and fail closed on unknown, duplicate, or missing result IDs.
4. Cursor advancement must be monotonic and must not skip any unresolved/rejected operation. ACK persistence, retry state, and cursor update must be atomic or otherwise crash-safe.
5. Android `AuthRepository.kt` currently creates/authenticates local Room accounts and contains a fixed initial ADMIN code. This must not be used for server-authoritative V2 authentication. Remove the fixed bootstrap credential from production code and route initial owner bootstrap, login, device enrollment/approval, session validation/revocation, and logout through the documented server lifecycle.
6. Confirm the Android implementation of Pull and Bootstrap, the outbox data model/DAO transaction semantics, and the exact Worker event cursor semantics before implementation. Avoid claiming those are absent based on one repository file.

## Required test coverage (offline)

- Golden JSON request/response fixtures: Android serialization ↔ Worker validation, supported protocol version, required fields, payload object encoding, and rejection of malformed/unsupported versions.
- Auth lifecycle: bootstrap code is never embedded in APK/source; login/session response parsing; expired/revoked session; pending versus active device; store and role scope.
- Device signing: Android-compatible P-256 key format, exact UTF-8 body bytes/hash, canonical method/path/timestamp/nonce/device ID; valid signature succeeds; altered body/path, stale timestamp, malformed signature, and nonce replay fail.
- Push: mixed APPLIED/REJECTED outcomes, idempotent retry, duplicate/unknown result IDs, partial HTTP failure, and preservation of pending operations.
- Pull/bootstrap: event ordering, store filtering, vendor redaction, bootstrap snapshot/cursor, and replay-safe cursor handling.
- Cursor/outbox: cursor never decreases; no advancement with missing ACK or rejected operation; crash between response and persistence is safely retried; only acknowledged mutation IDs are marked synced.
- Worker unit/integration tests use local test bindings only. No test may target the live staging hostname or Cloudflare D1.

## Exit criteria

- Android and Worker share one documented protocol version and generated/fixture-verified wire shapes.
- Android auth and sync both use the same device/session security model.
- All required tests and existing CI checks pass.
- The staging readiness marker remains in place until a separately approved disposable-D1 verification is performed against the exact merged commit.
