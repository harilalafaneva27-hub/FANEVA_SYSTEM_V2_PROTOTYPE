import { describe, expect, it } from "vitest";
import { readBootstrapSnapshot } from "../src/sync";
import { isMGA, parseMutation, redactVendorEvent, trustedMutationScopeJson, isReadbackScopeAuthorized } from "../src/sync";

const uuid = "123e4567-e89b-42d3-a456-426614174000";
const key = "223e4567-e89b-42d3-a456-426614174000";

describe("authoritative sync contract validation", () => {
  it("accepts only safe whole-MGA integers", () => {
    expect(isMGA(0)).toBe(true);
    expect(isMGA(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isMGA(-1)).toBe(false);
    expect(isMGA(1.5)).toBe(false);
    expect(isMGA(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(isMGA("100")).toBe(false);
    expect(isMGA(0, false)).toBe(false);
  });

  it("accepts a versioned stock mutation with an assigned-store selector", () => {
    expect(parseMutation({
      idempotencyKey: key, entityType: "STOCK", action: "SET", entityId: uuid,
      expectedVersion: 2, storeId: "A1", payload: { productId: uuid, quantity: 12 },
    })).not.toBeNull();
  });

  it("rejects malformed IDs, unsafe versions, and invalid store identifiers", () => {
    const base = {
      idempotencyKey: key, entityType: "STOCK", action: "SET", entityId: uuid,
      expectedVersion: 0, storeId: "A1", payload: { productId: uuid, quantity: 0 },
    };
    expect(parseMutation({ ...base, idempotencyKey: "not-a-uuid" })).toBeNull();
    expect(parseMutation({ ...base, expectedVersion: Number.MAX_SAFE_INTEGER + 1 })).toBeNull();
    expect(parseMutation({ ...base, storeId: "A6" })).toBeNull();
    expect(isMGA(1.25)).toBe(false);
  });

  it("requires CUSTOMER_ACCOUNT to carry an explicit store scope", () => {
    const account = {
      idempotencyKey: key, entityType: "CUSTOMER_ACCOUNT", action: "UPSERT", entityId: uuid,
      expectedVersion: 0, storeId: "A1", payload: { creditLimitMga: 25000, status: "ACTIVE" },
    };
    expect(parseMutation(account)).not.toBeNull();
    expect(parseMutation({ ...account, storeId: undefined })).toBeNull();
    expect(parseMutation({ ...account, storeId: "A6" })).toBeNull();
  });

  it("requires explicit whole MGA values for product and customer mutations", () => {
    const product = {
      idempotencyKey: key, entityType: "PRODUCT", action: "UPSERT", entityId: uuid,
      expectedVersion: 0, payload: { productCode: "P-1", name: "Produit", purchasePriceMga: 10, sellingPriceMga: 20 },
    };
    expect(parseMutation(product)).not.toBeNull();
    const customer = {
      idempotencyKey: key, entityType: "CUSTOMER", action: "UPSERT", entityId: uuid,
      expectedVersion: 0, payload: { displayName: "Client", creditLimitMga: 500 },
    };
    expect(parseMutation(customer)).not.toBeNull();
  });
});

describe("immutable mutation readback scope derivation", () => {
  const session = { principalId: "admin-1", deviceId: "dev_" + "a".repeat(64),
    role: "ADMIN" as const, storeIds: ["A1", "A2"] };

  it("fails closed for legacy, malformed, duplicate, unsorted, and ungranted readback scopes", () => {
    expect(isReadbackScopeAuthorized(null, ["A1", "A2"])).toBe(false);
    expect(isReadbackScopeAuthorized("not-json", ["A1", "A2"])).toBe(false);
    expect(isReadbackScopeAuthorized('{"store":"A1"}', ["A1"])).toBe(false);
    expect(isReadbackScopeAuthorized('["A1","A1"]', ["A1"])).toBe(false);
    expect(isReadbackScopeAuthorized('["A2","A1"]', ["A1", "A2"])).toBe(false);
    expect(isReadbackScopeAuthorized('["A1","A2"]', ["A1"])).toBe(false);
    expect(isReadbackScopeAuthorized('["A1","A2"]', ["A1", "A2"])).toBe(true);
  });

  it("uses the complete global store set for PRODUCT and CUSTOMER mutations", () => {
    const product = parseMutation({ idempotencyKey: key, entityType: "PRODUCT", action: "UPSERT",
      entityId: uuid, expectedVersion: 0, payload: { productCode: "P-1", name: "P",
        purchasePriceMga: 10, sellingPriceMga: 20 } });
    const customer = parseMutation({ idempotencyKey: key, entityType: "CUSTOMER", action: "UPSERT",
      entityId: uuid, expectedVersion: 0, payload: { displayName: "Client" } });
    expect(product && trustedMutationScopeJson(product, session)).toBe('["A1","A2","A3","A4","A5"]');
    expect(customer && trustedMutationScopeJson(customer, session)).toBe('["A1","A2","A3","A4","A5"]');
  });

  it("limits STOCK and CUSTOMER_ACCOUNT to a server-granted store", () => {
    const stock = parseMutation({ idempotencyKey: key, entityType: "STOCK", action: "SET",
      entityId: uuid, expectedVersion: 0, storeId: "A2", payload: { productId: uuid, quantity: 3 } });
    const ungranted = parseMutation({ idempotencyKey: key, entityType: "STOCK", action: "SET",
      entityId: uuid, expectedVersion: 0, storeId: "A3", payload: { productId: uuid, quantity: 3 } });
    expect(stock && trustedMutationScopeJson(stock, session)).toBe('["A2"]');
    expect(ungranted && trustedMutationScopeJson(ungranted, session)).toBeNull();
  });
});

describe("VENDEUR event redaction", () => {
  it("removes nested PRODUCT purchase price from the actual generic event envelope", () => {
    const event = {
      entityId: uuid,
      version: 2,
      actorPrincipalId: "seller-1",
      mutationId: key,
      payload: {
        productCode: "P-1",
        name: "Produit",
        purchasePriceMga: 800,
        sellingPriceMga: 1200,
      },
    };
    const redacted = redactVendorEvent("PRODUCT", event);
    expect((redacted.payload as Record<string, unknown>).purchasePriceMga).toBeUndefined();
    expect((redacted.payload as Record<string, unknown>).sellingPriceMga).toBe(1200);
    expect(event.payload.purchasePriceMga).toBe(800);
  });

  it("removes flat legacy PRODUCT purchase price as defense in depth", () => {
    const redacted = redactVendorEvent("PRODUCT", {
      productCode: "P-1",
      purchasePriceMga: 800,
      sellingPriceMga: 1200,
    });
    expect(redacted.purchasePriceMga).toBeUndefined();
    expect(redacted.sellingPriceMga).toBe(1200);
  });

  it("redacts CREDIT sale customer and remaining debt but preserves own sale totals", () => {
    const redacted = redactVendorEvent("SALE", {
      saleType: "CREDIT",
      customerId: "customer-secret",
      remainingMga: 700,
      totalMga: 1200,
      paidMga: 500,
    });
    expect(redacted.customerId).toBeUndefined();
    expect(redacted.remainingMga).toBeUndefined();
    expect(redacted.customerRedacted).toBe(true);
    expect(redacted.totalMga).toBe(1200);
    expect(redacted.paidMga).toBe(500);
  });
});

describe("atomic bootstrap snapshot reader", () => {
  it("loads watermark, products, customers and assigned-store stock through one D1 batch", async () => {
    let batchCalls = 0;
    let batchSql: string[] = [];
    let boundStores: string[] = [];
    const rows = [
      { results: [{ cursor: 41 }] },
      { results: [{ product_id: "product-1", selling_price_mga: 1200 }] },
      { results: [{ customer_id: "customer-1", current_debt_mga: 500 }] },
      { results: [{ store_id: "A1", product_id: "product-1", quantity: 7 }] },
    ];
    const db = {
      prepare(sql: string) {
        return {
          sql,
          bind(...values: unknown[]) { boundStores = values.map(String); return this; },
        };
      },
      async batch(statements: Array<{sql?: string}>) {
        batchCalls++;
        batchSql = statements.map(statement => statement.sql ?? "");
        return rows;
      },
    };
    const snapshot = await readBootstrapSnapshot(
      { DB: db } as unknown as Parameters<typeof readBootstrapSnapshot>[0],
      "ADMIN",
      ["A1"],
    );
    expect(batchCalls).toBe(1);
    expect(batchSql).toHaveLength(4);
    expect(boundStores).toEqual(["A1"]);
    expect(snapshot).toEqual({
      cursor: 41,
      products: rows[1].results,
      customers: rows[2].results,
      stocks: rows[3].results,
    });
    expect(batchSql[0]).toContain("MAX(cursor)");
    expect(batchSql[2]).toContain("business_customer_store_accounts");
    expect(batchSql[2]).toContain("a.store_id IN (?)");
    expect(batchSql[3]).toContain("store_id IN (?)");
  });

  it("does not include customer rows in a VENDEUR bootstrap query", async () => {
    let statements: Array<{sql?: string}> = [];
    const db = {
      prepare(sql: string) {
        return { sql, bind() { return this; } };
      },
      async batch(input: Array<{sql?: string}>) {
        statements = input;
        return [{ results: [{ cursor: 0 }] }, { results: [] }, { results: [] }, { results: [] }];
      },
    };
    await readBootstrapSnapshot(
      { DB: db } as unknown as Parameters<typeof readBootstrapSnapshot>[0],
      "VENDEUR",
      ["A2"],
    );
    expect(statements[2].sql).toContain("WHERE 1=0");
    expect(statements[1].sql).not.toContain("purchase_price_mga");
  });
});
