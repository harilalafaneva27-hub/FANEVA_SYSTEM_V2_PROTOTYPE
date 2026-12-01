# Customer and Debt Store-Scope Design

**Status: Implemented in FANEVA V2; offline CI validated; live D1 migration not performed.**

Target branch: `fix/android-worker-contract-auth-alignment`  
Validated commit: `4453a7260b8c07ceca89a42e49d4cb862ed22f05`  
Scope: FANEVA V2 only. This document does not authorize deployment or live D1 writes.

## Decision implemented

- A customer is one global identity (`business_customers.customer_id`).
- A customer's commercial account is store-specific. Credit limit and debt balance are scoped by the composite key `(customer_id, store_id)`.
- A customer may be linked to multiple stores without duplicating the global identity.
- A historical ledger/payment row whose `store_id` is NULL remains unassigned. Never infer A1 or any other store.
- Only ADMIN may create/change customer-store account limits and make debt payments.
- GERANT may read customers and account balances only for stores in the authenticated grant set.
- VENDEUR receives no customer/debt bootstrap projection and no CUSTOMER/CUSTOMER_ACCOUNT/DEBT_PAYMENT Pull events.

## Worker implementation

Migration `0008_customer_store_accounts.sql` adds the per-store customer account with integer MGA credit limit, ACTIVE/INACTIVE status, optimistic version and composite primary key. The Worker:
- accepts explicit `CUSTOMER_ACCOUNT` mutations with customer UUID and store scope;
- uses the store-specific account for credit-sale limit checks and debt calculations;
- checks the exact store account for debt payment;
- keeps account balances and ledger/payment effects store-scoped;
- filters customer/debt data by authenticated store grants and role.

The migration is included in the reviewed migration manifest and offline migration tests. It has **not** been applied to live D1 as part of this PR.

## Android Room and repository implementation

- Added `CustomerStoreAccountEntity` keyed by `(customerId, storeId)` and a store-specific read projection.
- Added `storeId` to new debt-payment rows. Historical rows remain NULL/unassigned.
- Customer creation writes one global customer identity plus a separate account for the selected store.
- Customer/debt DAO projections calculate balances from sales and payments for the selected store only.
- SALE and DEBT_PAYMENT outbox adapters use server customer UUIDs and explicit store scope.
- Debt-payment ViewModel calls require an ADMIN session and a matching store grant.
- VENDEUR customer/debt projections are hidden.

## Verification

The PR's offline checks cover:
- A1/A2 customer account separation and store-scoped credit/debt calculations.
- Store-scoped sale/payment authorization and atomic Worker business handlers.
- Vendor denial/redaction for customer/debt bootstrap and Pull.
- Preservation of NULL-store historical rows during migration.
- Android Room/repository/WorkerV1 applier and coordinator tests.

Validated commit `4453a7260b8c07ceca89a42e49d4cb862ed22f05`:
- Android Build #710 — SUCCESS.
- Worker Security Tests — SUCCESS.
- D1 Read-Only Audit Offline Validation — SUCCESS.

The disposable-D1 provisioning job was skipped; no live D1 migration or write was performed.

## Release gates

- Keep the migration and Worker changes behind the existing staging readiness gate.
- Apply migration 0008 to a disposable or live database only under separate explicit authorization for that exact target.
- Do not deploy the Worker or perform a live staging round-trip under this offline validation.
- Do not modify or migrate the Legacy V1 APK or data.
- PR #138 remains OPEN / DRAFT and is not merged.
