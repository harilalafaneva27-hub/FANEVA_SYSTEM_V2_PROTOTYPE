# ADMIN Device Recovery — Security Contract (Design Only)

Status: design proposal. This document does not implement an endpoint, migration, issuer, Android UI, or deployment.

## 1. Objective and non-goals

Recover access to the one existing ACTIVE ADMIN principal after Android Keystore loss/reinstallation, by activating one newly enrolled PENDING device and creating a session for that same principal.

This flow MUST NOT:
- create, rename, disable, or replace an ADMIN principal;
- reuse Owner Bootstrap or weaken its one-time first-ADMIN invariant;
- activate an arbitrary PENDING device;
- accept a device ID supplied only in an unsigned body;
- enable login before the device is ACTIVE;
- touch Main Staging during development or validation.

## 2. Evidence motivating the flow

- Device IDs are derived from the P-256 public-key fingerprint.
- Enrollment verifies proof of possession and inserts a device as PENDING.
- Login and session validation require an ACTIVE device.
- Existing device approval requires a valid session from a different ACTIVE ADMIN device; the Android UI has no device-approval screen.
- Owner Bootstrap is first-ADMIN-only and its issuer refuses when an ACTIVE ADMIN already exists.

Therefore a newly installed app cannot self-approve through ordinary login or first-owner bootstrap.

## 3. Proposed state machine

`UNENROLLED -> PENDING -> ACTIVE`

1. Android explicitly enrolls its newly generated Keystore key. This is a D1 write and must be separately authorized by the operator.
2. An operator-run, interactive recovery issuer verifies the exact Disposable D1 identity, exact Worker DB binding, exactly one ACTIVE ADMIN, and the exact target device in PENDING state.
3. The issuer generates 32 cryptographically random bytes, stores only SHA-256(code), and binds the challenge to the existing ADMIN principal ID and exact pending device ID. Proposed TTL: 15 minutes; maximum attempts: 5; single use.
4. The raw code is displayed only in an interactive terminal, never in CI output, GitHub inputs, chat, logs, source, or telemetry.
5. Android submits the code, existing ADMIN username and password, signed by the pending device's P-256 key.
6. Worker verifies proof of possession, challenge status/expiry/attempt count, exact device binding, exact ACTIVE ADMIN principal binding, and PBKDF2 password verifier.
7. On success, one atomic D1 batch consumes the challenge, activates only that PENDING device, creates a session bound to its key version, and appends an immutable security audit event.
8. Android stores the returned session and proceeds to the normal authenticated app.

## 4. Challenge data constraints

A new migration may add a `device_recovery_challenges` table with:
- opaque challenge ID primary key;
- unique 64-character SHA-256 digest only (never plaintext code);
- exact ADMIN principal foreign key;
- exact target device foreign key;
- status constrained to ISSUED / CONSUMED / LOCKED / EXPIRED;
- issued_at, expires_at, failed_attempts constrained to 0..5;
- consumed_at and consumed_by_device_id, consistent with status;
- a uniqueness rule preventing multiple outstanding challenges for the same target device.

Do not store the password, session token, raw recovery code, or public-key private material in this table.

## 5. Endpoint contract

Proposed route: `POST /v1/auth/device-recovery`.

- Accept only a signed request from a PENDING device.
- Require bounded JSON body and strict field validation.
- Verify username maps to the challenge's bound ADMIN principal; do not permit principal selection by request body.
- Verify password using the existing PBKDF2 parameters and constant-time digest comparison.
- For wrong password or invalid attempt on a known challenge, increment the challenge's global attempt counter atomically; lock at five.
- Return a generic failure for invalid/expired/consumed/wrong-device challenges; do not reveal whether a username or challenge exists.
- Success transaction must conditionally consume the challenge, conditionally activate the exact PENDING device, create a session bound to the same device/key_version, and append `ADMIN_DEVICE_RECOVERY_COMPLETED` to the append-only audit chain.
- If any guarded batch step fails, return conflict and issue no session. Verify all expected changes and audit persistence before returning a bearer token.
- Never revoke the existing ADMIN's other sessions or devices as a side effect.

## 6. Issuer requirements

A separate interactive Disposable-only issuer is required; do not extend or weaken the first-owner bootstrap issuer.

Before any write, it must:
- verify the exact Disposable D1 UUID and name;
- verify the Disposable Worker has DB bound to that exact D1;
- verify exactly one ACTIVE ADMIN exists;
- verify the requested target device exists and is PENDING;
- verify no unexpired challenge already exists for that target;
- require an exact typed confirmation string.

The issuer must use scoped credentials, write only the challenge digest and metadata, and display the raw code only when stdin/stdout are TTY and CI is not active. It must refuse Main Staging and every unknown D1 identity.

## 7. Required tests before any live use

Worker unit/integration tests:
- valid recovery activates only the bound PENDING device and creates a session for the same existing ADMIN;
- no second ADMIN is created;
- wrong password, wrong device, wrong principal, invalid format, expired, consumed, locked, and replayed code are rejected;
- concurrent submissions cannot consume the same challenge twice;
- attempts are global to the challenge and lock exactly at the configured limit;
- no token/session is returned if activation, challenge consumption, or audit persistence fails;
- existing device/session state is unchanged except for the newly activated device and new session;
- signed request nonce replay remains rejected.

Issuer tests:
- exact D1 identity and Worker binding required;
- zero or multiple ACTIVE ADMIN rows refuse issuance;
- non-PENDING or unknown device refuses issuance;
- duplicate outstanding challenge refuses issuance;
- raw code is absent from SQL parameters and persisted rows;
- non-interactive/CI execution never prints the code;
- all non-Disposable identities refuse before writes.

Android tests:
- recovery UI is distinct from Owner Bootstrap;
- password and code are not logged or persisted;
- success stores only the returned session using the existing secure credential path;
- failure preserves the pending state and offers no automatic bootstrap fallback.

## 8. Release gates

1. Implement migration, Worker route, issuer, and automated tests on a feature branch.
2. Run all CI, static security checks, migration tests, and mocked issuer tests.
3. Review the complete diff and threat model.
4. Deploy only to the Disposable Worker after explicit deployment authorization.
5. Only after that, separately request authorization to enroll the Huawei device and issue a challenge against the Disposable D1.
6. Verify device status, principal/session binding, audit event, and real Android login.
7. Main Staging remains untouched until the user explicitly authorizes a separate promotion plan.

## 9. Current safety boundary

This design-only PR must not run a D1 write, migration, Worker deployment, APK installation, or device enrollment. V1 remains completely untouched.
