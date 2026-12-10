import test from "node:test";
import assert from "node:assert/strict";

const protectedIds = new Set([
  "db0a27e3-898c-4116-8730-7bd1da0a1a10",
  "9123b4c4-49b5-411a-a583-a1b3d65aab0d",
]);

function verdict({uuid,name,workerRefs=[]}) {
  if(protectedIds.has(uuid)||workerRefs.length) return "KEEP";
  if(!name.startsWith("faneva-v2-disposable-")) return "OUT_OF_SCOPE";
  return "HOLD";
}

test("main staging and known-good roundtrip are always KEEP",()=>{
  assert.equal(verdict({uuid:"db0a27e3-898c-4116-8730-7bd1da0a1a10",name:"faneva-v2-staging-db"}),"KEEP");
  assert.equal(verdict({uuid:"9123b4c4-49b5-411a-a583-a1b3d65aab0d",name:"faneva-v2-disposable-20261128-test03"}),"KEEP");
});
test("Worker-bound disposable is KEEP regardless of row count",()=>{
  assert.equal(verdict({uuid:"random",name:"faneva-v2-disposable-x",workerRefs:["worker"]}),"KEEP");
});
test("unbound disposable remains HOLD until backup and external dependency evidence exists",()=>{
  assert.equal(verdict({uuid:"random",name:"faneva-v2-disposable-x"}),"HOLD");
});
test("non-disposable database is out of scope",()=>{
  assert.equal(verdict({uuid:"random",name:"faneva-v2-staging-db"}),"OUT_OF_SCOPE");
});

test("audit implementation includes schema, FK and security evidence collection",async()=>{
  const {readFile}=await import("node:fs/promises");
  const source=await readFile(new URL("./unified-disposable-d1-deep-audit.mjs",import.meta.url),"utf8");
  assert.match(source,/pragma_table_xinfo/);
  assert.ok(source.includes("pragma_table_xinfo('${t.name}')"));
  assert.doesNotMatch(source,/pragma_table_xinfo\(\?\)/);
  assert.match(source,/pragma_foreign_key_check/);
  assert.match(source,/securityDimensions/);
  assert.match(source,/repositoryReferences/);
  assert.match(source,/backupRestoreVerified:false/);
  assert.match(source,/deletionEligible:false/);
});
