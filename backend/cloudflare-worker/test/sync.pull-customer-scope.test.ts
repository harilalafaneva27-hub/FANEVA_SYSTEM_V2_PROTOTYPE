import { describe, expect, it } from "vitest";
import { syncPull } from "../src/sync";

const TOKEN = "A".repeat(43);
const DEVICE = "dev_" + "a".repeat(64);

class PullStatement {
  private values: unknown[] = [];
  constructor(private readonly sql: string, private readonly db: PullDatabase) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() {
    if (this.sql.includes("FROM auth_sessions")) {
      return { principal_id: "gerant-1", device_id: DEVICE, role: "GERANT" } as T;
    }
    if (this.sql.includes("high_watermark")) return { high_watermark: 12 } as T;
    return null as T | null;
  }
  async all<T>() {
    if (this.sql.includes("FROM auth_store_grants")) {
      return { results: [{ store_id: "A1" }] as T[] };
    }
    if (this.sql.includes("FROM sync_events")) {
      this.db.pullSql = this.sql;
      this.db.pullBindings = this.values;
      return { results: [] as T[] };
    }
    return { results: [] as T[] };
  }
  async run() { return { meta: { changes: 1 } }; }
}

class PullDatabase {
  pullSql = "";
  pullBindings: unknown[] = [];
  prepare(sql: string) { return new PullStatement(sql, this); }
}

describe("GERANT Pull customer visibility", () => {
  it("requires an ACTIVE customer account in the event store", async () => {
    const db = new PullDatabase();
    const response = await syncPull(new Request("https://worker.test/v1/sync/pull", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "X-Faneva-Device-Id": DEVICE,
        "content-type": "application/json",
      },
      body: JSON.stringify({ afterCursor: 0, storeId: "A1" }),
    }), { DB: db } as unknown as Parameters<typeof syncPull>[1]);

    expect(response.status).toBe(200);
    expect(db.pullSql).toContain("a.store_id=sync_events.store_id");
    expect(db.pullSql).toContain("a.status='ACTIVE'");
    expect(db.pullBindings).toEqual([0, 12, "A1", "CUSTOMER", 100]);
  });
});
