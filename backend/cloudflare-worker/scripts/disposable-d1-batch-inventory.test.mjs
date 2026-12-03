import test from "node:test";
import assert from "node:assert/strict";
import { classifyDatabase } from "./disposable-d1-batch-inventory.mjs";

const staging = "db0a27e3-898c-4116-8730-7bd1da0a1a10";
const roundtrip = "9123b4c4-49b5-411a-a583-a1b3d65aab0d";

test("never classifies protected staging or roundtrip databases for deletion", () => {
  assert.equal(classifyDatabase({id:staging,name:"faneva-v2-staging-db",totalRows:0,workerRefs:[]}), "KEEP_PROTECTED");
  assert.equal(classifyDatabase({id:roundtrip,name:"faneva-v2-disposable-20261128-test03",totalRows:0,workerRefs:[]}), "KEEP_PROTECTED");
});

test("nonempty disposable database is review only, even with no Worker binding", () => {
  assert.equal(classifyDatabase({id:"other-id",name:"faneva-v2-disposable-test",totalRows:20,workerRefs:[]}), "REVIEW_NONEMPTY");
});

test("Worker-bound disposable database is retained even when empty", () => {
  assert.equal(classifyDatabase({id:"other-id",name:"faneva-v2-disposable-test",totalRows:0,workerRefs:["worker-a"]}), "KEEP_WORKER_BOUND");
});

test("only empty and unbound disposable database becomes a candidate, never auto-deleted", () => {
  assert.equal(classifyDatabase({id:"other-id",name:"faneva-v2-disposable-test",totalRows:0,workerRefs:[]}), "DELETE_CANDIDATE_REQUIRES_EXTERNAL_CONFIRMATION");
});

test("non-disposable databases remain out of scope", () => {
  assert.equal(classifyDatabase({id:"other-id",name:"faneva-v2-staging-db",totalRows:0,workerRefs:[]}), "OUT_OF_SCOPE");
});
