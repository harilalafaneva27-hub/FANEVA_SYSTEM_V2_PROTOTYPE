import test from "node:test";
import assert from "node:assert/strict";
import { findTargetBindings, nextInventoryPage } from "./three-historical-disposable-d1-worker-bindings-readonly.mjs";

const ids = [
  "81760fc4-8540-4bb9-baf6-81c2a7f4237c",
  "0bdd3a3c-aa2b-4bf5-ad54-6f9cb92de467",
  "398245e4-b98b-4348-a5d4-57b67cefda83",
];

test("matches canonical database_id and legacy id fields for exact D1 UUIDs", () => {
  const result = findTargetBindings([
    { name: "worker-a", bindings: [{ type: "d1", database_id: ids[0] }, { type: "kv_namespace", id: ids[1] }] },
    { name: "worker-b", bindings: [{ type: "d1", database_id: ids[1] }, { type: "d1", id: ids[2] }] },
    { name: "unrelated", bindings: [{ type: "d1", database_id: "60017657-0fd2-43c7-89d4-cad3be6ebaec" }] },
  ]);
  assert.deepEqual(result[ids[0]], ["worker-a"]);
  assert.deepEqual(result[ids[1]], ["worker-b"]);
  assert.deepEqual(result[ids[2]], ["worker-b"]);
});

test("returns empty matches only after complete supplied inventory", () => {
  const result = findTargetBindings([{ name: "worker", bindings: [] }]);
  for (const id of ids) assert.deepEqual(result[id], []);
});

test("fails closed when bindings are unavailable", () => {
  assert.throws(() => findTargetBindings([{ name: "worker" }]), /Bindings missing/);
});

test("fails closed when a D1 binding has no database identifier", () => {
  assert.throws(() => findTargetBindings([{ name: "worker", bindings: [{ type: "d1", name: "DB" }] }]), /D1 database identifier missing/);
});

test("uses total_pages when Cloudflare supplies pagination metadata", () => {
  assert.equal(nextInventoryPage({ page: 1, pageLength: 100, totalPages: 3 }), 2);
  assert.equal(nextInventoryPage({ page: 3, pageLength: 100, totalPages: 3 }), null);
});

test("derives page count from total_count and per_page when total_pages is absent", () => {
  assert.equal(nextInventoryPage({ page: 1, pageLength: 100, totalCount: 201, perPage: 100 }), 2);
  assert.equal(nextInventoryPage({ page: 3, pageLength: 1, totalCount: 201, perPage: 100 }), null);
});

test("continues through full pages and stops at a short page when result_info is omitted", () => {
  assert.equal(nextInventoryPage({ page: 1, pageLength: 100 }), 2);
  assert.equal(nextInventoryPage({ page: 2, pageLength: 100 }), 3);
  assert.equal(nextInventoryPage({ page: 3, pageLength: 37 }), null);
});

test("does not claim completion after a full page without pagination metadata", () => {
  assert.equal(nextInventoryPage({ page: 1, pageLength: 100 }), 2);
});
