# Customer and Debt Store-Scope Design

Status: Accepted design; implementation pending.
Target branch: `fix/android-worker-contract-auth-alignment`.
Scope: FANEVA V2 only. This document does not authorize deployment or live D1 writes.

## Decision

- A customer is one global identity (`business_customers.customer_id`).
- A customer's commercial account is store-specific. Credit limit and debt balance are scoped by the composite key `(customer_id, store_id)`.
- A customer may be linked to multiple stores without duplicating the global identity.
- A historical ledger/payment row whose `store_id` is NULL remains unassigned. Never infer A1 or any other store.
- Only ADMIN may create/change customer-store account limits, make debt payments, and reconcile unassigned history.
- GERANT may read customers and account balances only for stores in the authenticated grant set.
- VENDEUR receives no customer/debt bootstrap projection and no CUSTOMER/DEBT_PAYMENT pull events.

## Required Worker schema

Add a migration (do not apply it to live D1 as part of this change) creating:

```sql
CREATE TABLE business_customer_store_accounts (
  customer_id TEXT NOT NULL,
  store_id TEXT NOT NULL CHECK (store_id IN ('A1','A2','A3','A4','A5')),
  credit_limit_mga INTEGER NOT NULL CHECK (credit_limit_mga >= 0),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (customer_id, store_id),
  FOREIGN KEY (customer_id) REFERENCES business_customers(customer_id)
);
CREATE INDEX idx_customer_store_accounts_store_status
  ON business_customer_store_accounts(store_id, status);
```

Do not backfill account rows from the old global `business_customers.credit_limit_mga`: that would silently grant every store the full historical limit. Keep the legacy column for compatibility until all clients migrate, but do not use it for new credit authorization.

New store balances must sum only ledger rows with the matching `customer_id` and `store_id`. Rows with `store_id IS NULL` are the unassigned historical balance and must be exposed only to ADMIN reconciliation tooling.

## Worker contract changes required before enabling protocol-v1

1. Introduce an explicit `CUSTOMER_ACCOUNT` mutation (ADMIN only) carrying `customerId`, `storeId`, and integer `creditLimitMga`; validate that the store is granted to the principal.
2. Keep `CUSTOMER` mutations global and limited to identity fields (display name, phone, address). Remove `creditLimitMga` from the global customer contract.
3. Credit SALE authorization must require an ACTIVE account for the exact sale store and calculate existing debt using `WHERE customer_id=? AND store_id=?`.
4. The atomic credit-limit guard inside the D1 batch must use the same store predicate and the account row for that store.
5. DEBT_PAYMENT must require an ACTIVE account for the exact store, calculate and re-check the balance using the same store predicate, and write payment + ledger + sync event atomically.
6. Bootstrap and pull must return customer identity plus only account rows/balances for the requested authorized stores. Do not return a global aggregate debt to GERANT.
7. ADMIN reconciliation reads NULL-store legacy ledger rows separately; no automatic attribution.

## Required Android Room model

- Add a Room `CustomerStoreAccountEntity` keyed by `(customerId, storeId)`, storing the per-store credit limit and account status.
- Add `storeId` to new debt-payment rows. The migration must leave existing rows NULL/unassigned; do not assign A1.
- Stop treating `CustomerEntity.creditLimit` and `CustomerEntity.currentDebt` as authoritative per-store values. Preserve legacy columns during migration for compatibility, then expose store-specific projections through DAO queries.
- Customer creation must create the global customer identity and a separate store-account relationship for the selected active store. Account creation/limit changes are ADMIN-only.
- Debt-payment creation must require an explicit authorized store and an ADMIN session. It must never update a global customer debt total.

## Required tests

### Worker
- Same customer can have independent A1 and A2 credit limits and balances.
- A1 credit sale cannot consume A2 credit headroom, and vice versa.
- A1 payment cannot reduce A2 debt.
- Missing/inactive customer-store account rejects credit sale and payment.
- GERANT without a store grant cannot read, create, or mutate that store account.
- VENDEUR cannot read customer/debt bootstrap or pull events, or submit CUSTOMER_ACCOUNT/DEBT_PAYMENT mutations.
- ADMIN can see scoped balances and NULL-store unassigned legacy balance; GERANT cannot see unassigned rows.
- Concurrent credit sales and debt payments remain atomic and cannot overrun a store account.
- Existing NULL-store history remains NULL after migration.

### Android
- Room migration from the current schema preserves customers, sales, payments, outbox, and identity mappings.
- Existing debt payments migrate with `storeId = NULL`.
- DAO projections for A1 exclude A2 and unassigned debt.
- Store switch changes customer-account/debt projection without leaking another store's data.
- GERANT/VENDEUR UI and repository permissions enforce the same grants; UI filtering alone is not a security boundary.

## Release gates

- Run Worker unit, contract, migration, and D1 integration tests on one commit.
- Run Android Room migration and repository/ViewModel tests on that same commit.
- Do not enable Push/Pull for CUSTOMER/DEBT until these gates pass.
- Do not deploy the Worker, run live D1 migrations, or perform bootstrap/roundtrip without separate explicit authorization.
