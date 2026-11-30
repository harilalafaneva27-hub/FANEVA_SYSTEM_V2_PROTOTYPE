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

## Read-only audit findings on PR #138 HEAD (5598e452)

The following gaps were confirmed by reading the Android and Worker source, not inferred from CI status:

1. **Push DTO remains incompatible.** Android `SyncRepository.kt` still emits `protocolVersion=2`, `operations[]`, and string `payloadJson`; Worker `syncPush()` accepts only `protocolVersion=1`, `mutations[]`, and object `payload`. Worker result rows are correlated by `idempotencyKey` and use `status=APPLIED|REJECTED|CONFLICT`; Android currently correlates legacy mutation IDs and has no conflict model.
2. **Signing code is not wired into transport.** `DeviceRequestSigner` exists, but `OkHttpSyncHttpClient` sends neither the four `X-Faneva-*` proof headers nor `Authorization: Bearer ...`. The constructor's default `deviceId="android-client"` is not a valid Worker device identity.
3. **Local authentication is still active and unsafe for V2.** `AuthRepository.kt` embeds `INITIAL_ADMIN_CODE = "290493"`, creates a local ADMIN in `ensureInitialAdmin()`, and authenticates ADMIN/SELLER against Room. `FanevaViewModel.init` calls that method. This directly contradicts server-authoritative authentication and must be removed from the V2 production path before any sync can be enabled.
4. **The ViewModel still seeds a privileged-looking local context.** Initial values are ADMIN / "Harilala R. (Admin)" / A1. These must not grant access or be treated as an authenticated server principal; the signed-in UI must be driven only by a validated server session and its role/store grants.
5. **Pull/bootstrap are Worker-side only at this point.** Worker exposes `/v1/sync/pull` and `/v1/sync/bootstrap`; no Android pull/bootstrap client path was found in the current `SyncRepository.kt`. The existing UUID import store is not yet connected to a server snapshot/event importer.
6. **Existing sync tests assert the legacy contract.** `SyncRepositoryTest.kt` uses non-UUID IDs and a fake response with `acknowledgedMutationIds`; these tests must be replaced with protocol-v1 golden fixtures and failure-closed response handling.

### Implementation sequence (offline-only)

- Phase A: define typed protocol-v1 request/result DTOs and golden JSON fixtures from the Worker contract; update tests before transport integration.
- Phase B: wire exact-body P-256 signing and Bearer session headers through a transport abstraction; implement enrollment/bootstrap/login/session/logout lifecycle without any embedded credential or local fallback.
- Phase C: implement safe push result correlation by idempotency key, persist only APPLIED outcomes, keep REJECTED/CONFLICT and unknown/missing/duplicate results retryable/visible, and make outbox state changes crash-safe.
- Phase D: implement authenticated bootstrap snapshot + pull page ingestion, import exact server UUIDs, apply store/role filtering, and advance cursor only after a complete committed page.
- Phase E: offline contract/integration tests, security tests, Android tests and APK build on one HEAD. Keep the staging readiness guard in place; no live deployment, bootstrap, or D1 write is part of this PR absent separate approval.

The PR is **not sync-ready** until all phases and the exit criteria above pass on the same commit.

### Additional producer/outbox audit (same HEAD)

The current business producers were traced in `FanevaRepository.kt`:

- **SALE:** local payload already has saleId, saleNumber, storeId and customer remote UUID, but each line serializes `qty` instead of Worker-required `quantity`. It also includes local-only code/price fields; the protocol adapter must whitelist only Worker-approved fields and put storeId in the mutation envelope. The current `entityId` must be the sale UUID.
- **TRANSFER:** payload contains the product remote UUID and from/to store IDs, but the envelope storeId must equal `fromStoreId`; only Worker-approved payload fields may be sent. The stable transfer UUID and idempotency key must be kept distinct only if the Worker contract requires them to be distinct.
- **DEBT_PAYMENT:** payload includes `amountMga`, customer remote UUID and note, but the producer currently omits the envelope's storeId. The server contract is ADMIN-only; the client must not treat local role state as authorization.
- **CUSTOMER:** producer currently writes `name` and `creditLimit`; Worker expects `displayName` and integer `creditLimitMga`. The mutation entityId must be the exact customer UUID.
- **PRODUCT:** producer currently writes `code` and `sellingPrice`, and omits required `purchasePriceMga`; Worker expects `productCode`, `sellingPriceMga`, `purchasePriceMga`, and integer MGA values. The mutation entityId must be the exact product UUID. Initial stock requires separate STOCK mutations with store scope and the same product UUID.
- **Outbox envelope gap:** `PendingSyncOperationEntity` stores mutationId, entityType, action, payloadJson and idempotencyKey, but not entityId, expectedVersion or storeId as first-class columns. These must be derived and validated deterministically from the stored payload or added via a carefully versioned Room migration; never synthesize a different entity UUID at retry time.
- **MGA conversion:** converting Double to Long must reject fractional, non-finite, negative (where prohibited), or out-of-range values; do not silently round/truncate.

No producer or outbox change is made by this audit-only commit. These exact mismatches are now explicit implementation requirements for the protocol adapter and its golden tests.

### Authentication hardening — first implementation slice

Commit series on the PR branch removes the unsafe local authentication path before wiring the network lifecycle:

- Removed the embedded initial ADMIN credential and local PBKDF2 authentication from `AuthRepository`.
- Removed local Room seller login and local seller creation as authentication/authorization sources.
- Removed `ensureInitialAdmin()` invocation from ViewModel startup.
- Removed privileged-looking default ADMIN role/name; the initial UI role is non-privileged and the operator name is blank.
- Replaced the login form with a fail-closed server-auth-required gate. It does not accept local credentials or create a local session.
- Deferred recovery of prepared business transfers until a future authenticated session is established; a signed-out launch must not initiate business recovery writes.
- Replaced the old tests that expected the hardcoded local ADMIN and Room seller accounts with tests asserting local authentication and seller creation are rejected.

This is an intentional security gate, **not yet a working login implementation**. The next authentication slice must add Android Keystore-backed enrollment proof, exact signed HTTP requests to `/v1/devices/enroll`, owner bootstrap, login, encrypted session-token persistence, session validation and server logout. Only after those server responses are verified may the ViewModel construct a `SignedIn` state. No staging Worker or D1 operation is required for offline implementation and tests.


## Android Worker authentication transport foundation

Implemented on the Android branch:
- `WorkerAuthTransport` signs the exact UTF-8 body bytes sent by OkHttp and attaches the four required `X-Faneva-*` proof headers.
- Transport methods now model the Worker routes for device enrollment, owner bootstrap, login, session validation, and logout. Session routes attach the Bearer token.
- Base URL validation requires an HTTPS origin and rejects embedded paths, query strings, and fragments. The base URL is injected; no staging hostname is hardcoded.
- `WorkerSessionStore` encrypts the opaque access token with AES-GCM using a non-exportable Android Keystore key; expiry is checked before returning a token.
- Offline unit tests cover base URL validation.

This is transport/storage infrastructure only. It is not yet wired into `AuthRepository`, the login/bootstrap UI, startup session validation, or logout state transitions. No Worker request was made and no D1 data was read or written. The next slice must add response DTO parsing, session principal validation, repository/ViewModel integration, and mock HTTP tests before any live environment can be considered.


### Worker authentication contract — source-verified on HEAD 82bdcf64

The endpoint handlers in `src/index.ts` and `src/auth.ts` were read directly. The Android request/response DTOs must follow these exact shapes:

- **Enroll** `POST /v1/devices/enroll`: signed by the new device key. JSON body is `{deviceId, publicKeySpkiB64Url}`; `deviceId` must equal `dev_` plus lowercase SHA-256 hex of the decoded SPKI bytes. Success is HTTP 202 with `{enrollmentStatus:"PENDING_OWNER_VERIFICATION",deviceId}`. Enrollment does not activate the device.
- **Owner bootstrap** `POST /v1/auth/bootstrap`: signed proof is accepted only for a PENDING device. JSON fields are exactly `bootstrapCode`, `username`, `password`, `displayName`. The bootstrap code is a 43-character base64url string; password is 12–128 characters; username is 3–64 characters matching letters/digits/dot/underscore/hyphen; display name is 2–100 characters. Success is HTTP 201 and returns `principal` plus `session`; this operation consumes the one-time code, activates this device, creates the ADMIN, grants A1–A5, and creates a session. It is a D1 write and must never be invoked in offline tests.
- **Login** `POST /v1/auth/login`: signed proof requires an ACTIVE device. JSON is `{username,password}`; success returns `{principal:{principalId,username,role,displayName,storeIds},session:{accessToken,tokenType:"Bearer",expiresAt}}`.
- **Session validation** `GET /v1/auth/session`: signed empty body plus `Authorization: Bearer <43-char-token>`. Success returns `{authenticated:true,principal:{principalId,username,role,displayName,storeIds}}`. It does not return a new expiry; the client must retain the stored expiry and treat 401/403 or malformed responses as signed-out.
- **Logout** `POST /v1/auth/logout`: signed body `{}` plus Bearer token. Success returns `{loggedOut:true}`. Local encrypted token clearing must occur only after a confirmed logout response, unless the user explicitly chooses local-only sign-out (which must not be described as server revocation).
- **Device approval** `POST /v1/devices/approve`: requires an existing ADMIN Bearer session and signed ACTIVE device; body `{targetDeviceId}`. This is needed to activate additional phones; it is not part of first-device bootstrap.

Security and integration checks:
1. Enrollment is a self-signed proof; the transport must send the exact same UTF-8 bytes it signed. The current `WorkerAuthTransport.enroll()` body uses only base64url/hex safe characters, so interpolation is structurally safe, but a typed JSON serializer with a golden fixture is preferable.
2. The current `WorkerAuthTransport` methods and `WorkerSessionStore` are not wired into `AuthRepository`, `MainActivity`, or `FanevaViewModel`. The current ViewModel starts SignedOut, but `logout()` is only local state reset and login still calls the fail-closed repository. Therefore there is still no working server login.
3. `UserSession` currently contains only id/name/email/role/defaultStoreId. It cannot represent the complete server grant set or opaque session expiry. The integration must map only validated role strings (ADMIN/GERANT/VENDEUR), validate every store ID against A1–A5, and select a default store only from the returned grants. Unknown roles, empty grants, malformed identifiers, missing fields, and invalid expiry must fail closed.
4. The Android manifest currently has no explicit `android.permission.INTERNET` declaration. Verify the merged manifest; add the permission to the app manifest if it is not supplied by a dependency. Do not assume Firebase supplies it.
5. The current transport accepts an injected HTTPS origin but no production-safe configuration has been wired. Do not hardcode the staging hostname or enable network requests until the intended Worker origin is supplied through a reviewed build configuration.
6. The P-256 signer uses a non-exportable Android Keystore key and SPKI fingerprint convention matching the Worker enrollment handler. Hardware-backed key storage is device-dependent; the code must not claim hardware backing on devices where Android Keystore does not provide it.

Next implementation slice: add strict Moshi DTOs and response validation tests from these exact shapes, then wire the repository and ViewModel using a mockable transport. Keep owner bootstrap callable only from an explicit first-owner flow and test it with a fake HTTP server; no live request, Worker deployment, or D1 mutation is authorized by this plan.


### Android auth DTO validation slice — commit c3e9676

Added generated Moshi DTOs and a strict `WorkerAuthResponseParser` for the exact Worker login and session-validation response contracts. Validation rejects unknown roles, malformed principal IDs/usernames, empty/duplicate/unknown store grants, non-Bearer tokens, malformed opaque tokens, expired sessions, and unauthenticated session responses. The default store is selected only from the validated server grants. Tests use fixed clocks and synthetic JSON only.

This slice is intentionally **not yet wired** into `AuthRepository` or the ViewModel. It does not perform HTTP requests, enroll devices, bootstrap an owner, or change any database. The next slice must inject the parser into a Worker-backed repository, persist the access token through `WorkerSessionStore`, validate stored sessions on startup, and expose explicit login/logout UI actions. Session validation must keep the locally stored expiry because the Worker validation endpoint returns no expiry.

### Worker-backed auth repository foundation — commit 3908e296

Added a mockable `WorkerAuthGateway`, an encrypted-credential adapter over `WorkerSessionStore`, and `WorkerBackedAuthRepository`:
- Login serializes the Worker request through Moshi, validates the complete response with `WorkerAuthResponseParser`, and persists only the validated opaque token/expiry.
- Startup restore requires a Worker session-validation response before returning a `UserSession`; 401/403 and malformed successful responses clear the stored credential. Transient network failures remain signed out and retain the encrypted credential for a later retry.
- Logout clears the encrypted credential only after a successful response explicitly containing `loggedOut: true`; HTTP errors or network failures retain it.
- Password character arrays are zeroed after the login attempt.
- Added fake-gateway tests for successful login, malformed login response, server-validated restore, unauthorized restore, and logout retention/clearing.
- Added the Android `INTERNET` permission to the app manifest.

This remains an isolated repository foundation: it is **not yet connected** to `AuthRepository`, `FanevaViewModel`, or the Compose login screen. No Worker origin has been configured and no HTTP request was made. The production Worker HTTPS origin must be supplied through reviewed configuration; do not substitute the staging hostname. Owner bootstrap remains a separate explicit first-owner flow and is not callable from this login repository.


### Android Worker authentication lifecycle wiring — current implementation slice

Implemented offline on the PR branch:

- UserSession now retains the complete validated allowedStoreIds grant set in addition to the default store. The response parser maps only Worker-issued A1–A5 grants, rejects empty/duplicate/unknown grants, and chooses the default store from that set.
- FanevaViewModel now restores a stored session through Worker validation during startup. A failed, expired, revoked, or unavailable validation leaves the UI signed out; a transient network failure does not manufacture a local session.
- Login UI delegates to the Worker-backed repository. The app never falls back to Room credentials.
- Device enrollment and first-owner bootstrap are separate user-triggered actions. Bootstrap is gated on a confirmed HTTP 202 pending-enrollment response in the current process. Neither operation runs automatically at startup or ordinary login.
- Logout retains the signed-in state and encrypted token unless the Worker confirms loggedOut: true.
- Active-store changes and saved store preferences are accepted only when the selected store is in the validated session grant set.
- WORKER_BASE_URL is empty by default and can be supplied only through explicit Gradle property/environment configuration. MainActivity constructs the signed Worker gateway only when that origin is non-empty and passes HTTPS-origin validation; otherwise the UI disables all Worker network actions. No staging hostname is embedded as a fallback.
- Added offline tests for separate enrollment/bootstrap gating and store-grant propagation.

This is still an offline implementation slice, not proof of production connectivity. No Worker request, deployment, bootstrap-code use, or D1 read/write was performed. A valid production Worker HTTPS origin must be separately verified and configured before real network authentication is enabled. PR #138 remains Draft pending CI and subsequent protocol-v1 sync implementation.
