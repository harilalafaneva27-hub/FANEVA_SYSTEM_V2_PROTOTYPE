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
