# Outbox Quarantine Reconciliation — Design and Acceptance Plan

**Status:** design gate; implementation not yet authorized by this document  
**Baseline:** `3681829e9ae3af53c916287fbfa2345ff6a5fb8b` (PR #207)  
**Scope:** Android Room outbox + authenticated Worker protocol v1 only  
**Explicit exclusions:** no Cloudflare D1 writes/migrations, no Worker deployment, no staging mutation, no V1 changes.

## 1. Verified current behavior

- `WorkerV1SyncCoordinator` sends only `PENDING` and `FAILED` rows. `CONFLICT` and `REJECTED` remain quarantined.
- A deterministic `VERSION_CONFLICT` is classified as `CONFLICT`; other deterministic server rejections become `REJECTED`.
- A transport/ambiguous failure remains `FAILED`, preserving the existing idempotency key for a safe retry.
- ACK state and server-version persistence are committed in one Room transaction.
- Pull pins a high-watermark across pages; each page applies entity changes and its cursor in one Room transaction.
- The outbox screen displays the error and payload, but exposes no reconciliation action or immutable resolution history.
- `purgeSyncedOperations()` deletes only `SYNCED` rows. Quarantined rows are not purged by that operation.

## 2. Non-negotiable invariants

1. Never resend a deterministic rejection using its original idempotency key.
2. Never silently delete, overwrite, or convert a quarantined mutation into `PENDING`.
3. Never blindly rebase a mutation onto a newer server version. A version conflict requires an authoritative Pull/readback and a domain-aware decision.
4. A replacement mutation, if justified, receives a new mutation UUID and a new idempotency key.
5. Preserve the original payload, rejection code, original key, creation time, and actor as immutable audit evidence.
6. A replacement is not proof of resolution until its own ACK is durably committed.
7. If the Worker cannot establish the authoritative entity state, fail closed and leave the original row quarantined.
8. Only an authenticated ADMIN may initiate/confirm reconciliation; server-side store grants and entity permissions remain authoritative.
9. No reconciliation action may advance the global Pull cursor independently of a successfully applied Pull page.
10. Bootstrap remains blocked while unresolved quarantine records exist.

## 3. Reconciliation lifecycle

### A. Inspect
- Show mutation ID, entity/action, store scope, rejection class/code, created time, attempt count, and current disposition.
- Mask or omit confidential payload fields in the normal UI; full payload inspection must be permission-gated and must never expose seller-forbidden purchase price, margin, or debt.
- Provide a read-only server refresh using the existing authenticated Pull/read path. Do not invent a client-side server state from the rejected payload.

### B. Classify
- `VERSION_CONFLICT`: refresh authoritative entity state and compare the intended operation with the current server entity/version.
- Authorization/store-scope rejection: do not offer automatic retry; require corrected permissions/session and a fresh user action.
- Validation/unsupported-action rejection: do not offer automatic retry; require domain correction.
- Idempotency-key reuse/corrupt cached outcome: terminal integrity incident; do not generate a replacement automatically.
- Unknown rejection code: terminal/manual review; preserve evidence.

### C. Resolve
- User reviews the refreshed server state and chooses a domain-level correction.
- The app creates a new domain operation through the normal repository/business validation path, not by editing arbitrary JSON.
- The new outbox row has a new mutation ID and idempotency key.
- Persist a reconciliation record linking original → replacement, reason, actor, timestamp, and state.
- Keep the original quarantined row immutable. Mark the reconciliation record `REPLACEMENT_PENDING`; do not mark the original resolved yet.

### D. Confirm
- On replacement ACK, atomically mark reconciliation `RESOLVED` and retain both rows and the server ACK metadata.
- On replacement rejection, leave the original unresolved and record the replacement's own quarantine state.
- On transport failure, retain the replacement as `FAILED` with its new key; retry only that replacement with the same new key.
- Provide an explicit, audited `NO_REPLACEMENT_REQUIRED` disposition only when authoritative readback proves the server already reflects the intended effect. Require ADMIN confirmation and record evidence/cursor; do not infer this from a missing row.

## 4. Persistence design to evaluate

Prefer a dedicated Room reconciliation table rather than overloading `lastError` or rewriting the original outbox row. Candidate fields:

- reconciliationId (UUID primary key)
- originalMutationId (unique foreign key to pending outbox row)
- replacementMutationId (nullable; unique when present)
- disposition (`REVIEW_REQUIRED`, `REPLACEMENT_PENDING`, `RESOLVED`, `NO_REPLACEMENT_REQUIRED`, `TERMINAL`)
- rejectionCode, resolutionReason, actorPrincipalId
- evidenceCursor, createdAt, updatedAt, resolvedAt

Before implementation, inspect current Room schema version/exported schemas and FK conventions. Add a forward-only Room migration and migration tests; do not reset or destructively recreate user databases. Do not add any Cloudflare schema/table unless a separately reviewed protocol requirement proves it necessary.

## 5. Required regression tests

### Coordinator / outbox
- Deterministic conflict is never resent with the original key.
- Deterministic rejection is never resent with the original key.
- Transport failure retries with the same key.
- New replacement uses a distinct mutation ID and idempotency key.
- Original quarantined payload/key remain unchanged after replacement creation.
- Original is not resolved before replacement ACK.
- Replacement ACK and reconciliation resolution commit atomically.
- Replacement rejection leaves reconciliation unresolved and preserves both records.
- Crash between server ACK and local persistence recovers without duplicate business effect.
- Concurrent/double confirmation cannot create two replacement rows.
- Bootstrap remains blocked until every quarantine has a valid terminal disposition.
- Pull failure or invalid event leaves cursor unchanged.

### Domain correctness
- SALE replacement does not double-decrement stock or duplicate sale/ledger rows.
- TRANSFER replacement does not double-debit source or double-credit destination.
- DEBT_PAYMENT replacement does not double-apply payment or reduce debt twice.
- CUSTOMER / CUSTOMER_ACCOUNT / PRODUCT / STOCK corrections respect server versions, store grants, and role visibility.
- VENDEUR cannot inspect confidential fields or invoke reconciliation.

### Migration and UI
- Room upgrade from every supported prior schema succeeds without data loss.
- Existing CONFLICT/REJECTED rows migrate to `REVIEW_REQUIRED` reconciliation records or remain discoverable as unresolved; no row is silently dropped.
- Outbox UI distinguishes retryable transport failure from deterministic quarantine and terminal integrity errors.
- Destructive actions require confirmation and ADMIN authorization; no “clear quarantine” shortcut.

## 6. Exit criteria before any live round-trip

- Android unit/Robolectric + Room migration tests pass.
- Worker contract tests prove cached deterministic outcomes and idempotency behavior.
- Independent review confirms no duplicate SALE/TRANSFER/DEBT_PAYMENT effects.
- CI runs on one immutable commit SHA and all required checks pass.
- Only then consider a protected disposable-D1 round-trip, with separate write/bootstrap gates and encrypted backup. Staging remains read-only until separately authorized.

## 7. Current decision

**Do not implement a generic “retry”, “dismiss”, or “mark resolved” button.** Those actions can lose business mutations or create duplicate financial/stock effects. Implement domain-aware reconciliation with immutable lineage and explicit confirmation instead.

This is a design/test plan only. It does not authorize D1 writes, migrations, Worker deployment, staging requests, database deletion, or any V1 access.

## 8. Implementation status after PRs #209–#212 (2026-12-08)

The following foundations are now merged on the production V2 branch:

- PR #209: Room v9 immutable outbox_reconciliation_records evidence and conditional DAO transitions.
- PR #210: authenticated, device-signed Worker POST /v1/sync/mutations/readback; server derives ADMIN role and authorized store scope, rejects legacy NULL scope, and returns a minimal terminal outcome without payload.
- PR #211: strict Android readback parser/client and ADMIN-only readback UI. Readback is deliberately read-only and does not resolve or replay a mutation.
- PR #212: atomic attachment of a replacement's new mutation/idempotency identifiers and atomic ledger resolution only when that exact replacement receives an authenticated Worker ACK.

Post-merge CI for PR #212 passed on merge commit 7e4f21a50056276d58660465b4ec4ec4b2a1e929:
- Worker Security: run #48116522257
- Android Build + Unit Tests: run #48116522239
- Room/Auth Migration: run #48116522192

The Android build artifact from run #48116522239 is faneva-v2-debug-apk, 22.87 MB, expires 2026-12-15. CI success is not a physical-device test and is not a disposable-D1 round-trip.

### Current implementation boundary

The foundations above do not yet provide a safe typed replacement-preparation workflow. The outbox UI currently exposes authenticated readback but no typed replacement form. Do not treat the existence of attachReplacement as permission to enqueue arbitrary payload JSON.

## 9. Typed replacement preparation — mandatory contract

### Readback gate

Before preparing any replacement, the application must obtain a fresh signed readback for the original mutation and verify that the returned idempotency key, entity type, and action exactly match the immutable Room evidence.

- If readback is APPLIED, replacement creation is forbidden. The ADMIN must use the separate already-applied evidence path; never create a second financial or stock effect.
- If readback is REJECTED or CONFLICT, replacement may be considered only after domain validation and explicit ADMIN confirmation.
- If readback is unavailable, malformed, mismatched, expired, or ambiguous, fail closed. Do not create a replacement.
- The readback result must be revalidated at the preparation boundary; UI-only gating is insufficient.

### Typed operator input; never clone old payload

Create new domain input models, not a generic editable JSON object. Each field must be supplied or deliberately confirmed by the ADMIN. Never prefill financial quantities/amounts from the quarantined payload without explicit review.

| Domain | Required explicit replacement input | Critical validation |
|---|---|---|
| SALE | New sale UUID, sale number, store, CASH/CREDIT, paid MGA, payment method, optional customer server UUID, product server UUIDs and quantities | 1–200 items; positive integer quantities; CREDIT requires customer; Worker calculates authoritative prices/totals; authorized store |
| TRANSFER | New transfer UUID, product server UUID, source/destination stores, positive quantity, reason | Distinct A1–A5 stores; ADMIN grants cover both source and destination; no local stock mutation during preparation |
| STOCK | Product server UUID, one granted store, absolute non-negative quantity | Explicit SET semantics; require fresh authoritative version; never interpret as an increment |
| DEBT_PAYMENT | Customer server UUID, store, positive MGA amount, payment method, note | ADMIN only; store grant; confirm current account/debt from authoritative state; never duplicate a payment |

The existing WorkerV1BusinessMutationAdapter is the final client-side shape validator for protocol-v1 payloads. Its required payload fields and action mapping must remain aligned with Worker validation. Product/customer/account replacement may be added only after their identity and store-scope semantics receive equivalent explicit typed contracts.

### Atomic preparation transaction

A single Room transaction must:

1. Re-read the reconciliation row and require OPEN, no replacement identifiers, and exact original mutation binding.
2. Require the authenticated session role to be ADMIN and validate every store in the typed request against session.allowedStoreIds.
3. Revalidate the fresh readback as REJECTED or CONFLICT; reject APPLIED.
4. Generate new UUID mutation and idempotency identifiers; require both differ from the original and from all existing outbox identifiers.
5. Build the payload only from the typed operator input; validate it with the protocol adapter.
6. Insert the new outbox operation as PENDING and attach its identifiers to the reconciliation row. Both writes must commit or roll back together.
7. Never alter the original outbox row or its immutable evidence. Never mark the ledger resolved at preparation time.

The replacement may be retried only with its own idempotency key after an ambiguous transport failure. Deterministic rejection of the replacement creates its own immutable quarantine evidence; it does not resolve the original reconciliation.

### Required tests before exposing UI

- Reject non-ADMIN, missing session, offline, Worker-disabled, missing/expired readback, mismatched original identity, and readback status APPLIED.
- Accept only fresh matching REJECTED/CONFLICT readback.
- Enforce per-domain required fields, MGA integer/range, UUID, quantity, item-count, CASH/CREDIT customer, and payment-method validation.
- Enforce one-store grants for SALE/STOCK/DEBT_PAYMENT and both-store grants for TRANSFER.
- Reject unknown entity/action and unsupported payload keys.
- Prove transaction rollback when outbox insert or ledger attachment fails.
- Prove concurrent attempts cannot attach two replacements.
- Prove original payload/status/idempotency key remain byte-for-byte unchanged.
- Prove no local stock, sale, transfer, customer debt, or payment tables are mutated by replacement preparation.
- Prove exact replacement ACK is the only path to REPLACED terminal state.

### Known review risk to address during implementation

The current readback display is a read-only presentation, not a durable preparation authorization. A later implementation must pass the verified WorkerMutationReadback into a domain service and re-check it there. It must not trust a status string supplied by Compose state or a caller-created DTO.

## 10. Updated decision

PRs #209–#212 implement the immutable ledger, server readback, Android readback, and exact-ACK linkage foundations. The next implementation unit is a domain-typed, ADMIN-only, transactionally atomic replacement preparation service, followed by tests and only then UI.

No live D1 writes/migrations, Worker deployment, staging mutation, database deletion, or V1 access is authorized by this plan.
