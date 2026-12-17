import test from "node:test";
import assert from "node:assert/strict";
import { findTargetBindings } from "./three-historical-disposable-d1-worker-bindings-readonly.mjs";

const ids = [
  "81760fc4-8540-4bb9-baf6-81c2a7f4237c",
  "0bdd3a3c-aa2b-4bf5-ad54-6f9cb92de467",
  "398245e4-b98b-4348-a5d4-57b67cefda83",
];

test("matches all three exact historical D1 UUIDs", () => {
  const result = findTargetBindings([
    { name: "worker-a", bindings: [{ type: "d1", id: ids[0] }, { type: "kv_namespace", id: ids[1] }] },
    { name: "worker-b", bindings: [{ type: "d1", id: ids[1] }, { type: "d1", id: ids[2] }] },
    { name: "unrelated", bindings: [{ type: "d1", id: "60017657-0fd2-43c7-89d4-cad3be6ebaec" }] },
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
