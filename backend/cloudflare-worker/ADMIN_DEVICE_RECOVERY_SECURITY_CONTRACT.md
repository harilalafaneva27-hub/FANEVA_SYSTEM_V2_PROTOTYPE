# ADMIN Device Recovery — Implemented Security Contract

Status: **implemented in repository; migration 0010 applied to Main Staging**. This document records the current code and schema, not a claim that a real Android recovery has been completed. No recovery code has been issued for Main Staging, and no device enrollment or recovery operation is authorized by this document.

## 1. Objective and non-goals

Recover access to the one existing ACTIVE ADMIN principal after Android Keystore loss/reinstallation by activating one newly enrolled PENDING device and creating a session for that same principal.

The flow MUST NOT:
- create, rename, disable, or replace an ADMIN principal;
- reuse Owner Bootstrap or weaken its first-ADMIN invariant;
- activate an arbitrary PENDING device;
- accept a device ID supplied only in an unsigned body;
- revoke existing ADMIN sessions or devices;
- touch Main Staging for recovery issuance or testing without separate explicit authorization.

## 2. Implemented components

- D1 migration: `migrations/0010_admin_device_recovery.sql`, applied to Main Staging through its separately authorized protected migration workflow.
- Worker endpoint: `POST /v1/auth/device-recovery` in `src/auth.ts`.
- Disposable-only issuer: `scripts/issue-admin-device-recovery-disposable.mjs`.
- Issuer tests: `scripts/issue-admin-device-recovery-disposable.test.mjs`.
- Android repository: `WorkerBackedAuthRepository.recoverAdminDevice()`.
- Android gateway: `SignedWorkerAuthGateway.recoverAdminDevice()`.
- Android composition: `MainActivity` constructs the signed gateway only when `WORKER_SYNC_ENABLED` is true and a nonblank Worker base URL is configured.
- Worker integration and Android repository tests cover recovery behavior and separation from Owner Bootstrap.

The Android path is wired in application composition. This does not by itself prove that a currently installed APK has been built with the intended Worker URL, that the target device is enrolled, or that a live recovery has succeeded.

## 3. State machine and protocol

`UNENROLLED -> PENDING -> ACTIVE`

1. Android explicitly enrolls its newly generated P-256 Keystore key; the Worker records the device as PENDING.
2. An operator-only issuer creates a challenge against the exact pinned Disposable D1 and its exact Worker DB binding.
3. The issuer generates 32 cryptographically random bytes (43-character base64url), stores only the SHA-256 hex digest, and binds the challenge to the existing ACTIVE ADMIN principal and exact PENDING device. TTL is 900 seconds; maximum failed attempts is five.
4. The raw code is shown once in an interactive terminal only; it must never be pasted into chat, GitHub, CI output, logs, source, or screenshots.
5. Android sends the recovery code, existing ADMIN username and password in a request signed by the PENDING device's P-256 key.
6. Worker verifies device proof, nonce uniqueness, challenge state/expiry/attempts, exact device binding, exact ACTIVE ADMIN principal binding, and the existing PBKDF2 password verifier.
7. A guarded D1 batch consumes the challenge, activates only the bound PENDING device, creates a session for the same ADMIN and device key version, and appends the security audit event.
8. Android stores the returned server session through its encrypted session credential path.

## 4. Database constraints and actual cardinality

Migration 0010 creates `admin_device_recovery_challenges` with:
- opaque recovery ID primary key;
- unique 64-character SHA-256 digest only;
- foreign keys to the existing ADMIN principal and target device;
- status constrained to ISSUED / CONSUMED / LOCKED;
- issued_at, expires_at, failed_attempts constrained by checks, with a fixed 900-second lifetime;
- consumed_at consistent with CONSUMED status.

**Important actual schema behavior:** the partial unique index `idx_admin_device_recovery_single_issued` is on `status` where `status='ISSUED'`. It permits only **one outstanding ISSUED challenge globally per D1**, not one per target device. The issuer also checks for any existing ISSUED challenge. A new issuance first locks expired ISSUED challenges, then inserts the new challenge. This global cardinality is intentional in the current implementation and must not be documented as per-device uniqueness.

Never store the password, session token, raw recovery code, or private key material in this table.

## 5. Worker endpoint security contract

- Accept only a signed request from a PENDING device.
- Enforce bounded request body and strict field validation.
- Resolve username only against the challenge's bound existing ACTIVE ADMIN principal; the request cannot select a principal.
- Verify password using the stored PBKDF2 parameters and constant-time digest comparison.
- Increment the challenge's failed-attempt counter for an incorrect ADMIN credential; lock at five.
- Reject invalid, expired, consumed, locked, or wrong-device challenges without exposing whether the challenge or username exists.
- Conditionally consume the challenge, activate only its exact PENDING device, create a session bound to the same principal/device/key version, and append `ADMIN_DEVICE_RECOVERY_COMPLETED`.
- Verify the guarded batch results and persisted audit event before returning a bearer token.
- Do not create another ADMIN and do not revoke existing ADMIN sessions/devices.

## 6. Disposable-only issuer safeguards

The issuer is a separate operator-run utility and is hard-pinned to:
- D1 UUID `60017657-0fd2-43c7-89d4-cad3be6ebaec`;
- D1 name `faneva-v2-disposable-47779880941-1`;
- Worker `faneva-v2-disposable-sync-preview`;
- Worker D1 binding `DB` pointing to that exact UUID.

It also verifies exactly one ACTIVE ADMIN and the exact target device in PENDING state. It requires the exact typed confirmation `ISSUE_DISPOSABLE_ADMIN_DEVICE_RECOVERY` before making any Cloudflare request. It refuses non-TTY or CI execution, and displays the raw code only after successful insertion. It must never be repointed to Main Staging or an unknown D1.

The issuer uses a Disposable D1 credential with write capability because challenge insertion and expiry-locking are D1 writes. It must be run only after a separate explicit operator authorization for Disposable D1 enrollment/issuance.

## 7. Test coverage and remaining verification

Repository tests cover:
- recovery of only the exact bound PENDING device for the existing ADMIN;
- one-time consumption and concurrent race behavior;
- five-attempt lockout and wrong-device rejection;
- separation from Owner Bootstrap and no local-auth fallback;
- exact Disposable D1 identity and Worker binding checks;
- issuer refusal without the exact typed confirmation and before network calls;
- refusal of non-pinned D1 identity;
- raw code digest-only persistence and exclusion of the plaintext code from SQL request bodies.

Still required before declaring end-to-end recovery complete:
- execute issuer tests in CI and inspect their results;
- deploy the recovery-capable Worker to Disposable only, after separate deployment authorization;
- separately authorize and perform enrollment of the test Android device on Disposable;
- separately authorize issuance of a Disposable recovery challenge;
- verify device activation, principal/session binding, audit persistence, and real Android login.

## 8. Release and safety gates

1. Keep all development and automated tests on feature branches with mocked issuer API calls.
2. Run CI, static security checks, migration tests, Worker integration tests, and issuer tests.
3. Review the complete diff and threat model.
4. Deploy to Disposable Worker only after explicit deployment authorization.
5. Obtain separate authorization before any Android device enrollment or recovery challenge issuance on Disposable.
6. Obtain separate authorization for any Main Staging recovery action or normal Worker deployment.
7. Keep Main Staging Maintenance Mode enabled until the operator explicitly authorizes disabling it.

V1 production APK and data remain untouched. This contract update and its code-only PR do not run a D1 write, migration, Worker deployment, APK installation, device enrollment, or recovery issuance.
