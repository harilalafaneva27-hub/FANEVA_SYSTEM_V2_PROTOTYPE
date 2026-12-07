import assert from "node:assert/strict";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const D1_TOKEN = process.env.CLOUDFLARE_D1_READ_TOKEN;
const WORKER_BINDINGS_B64 = process.env.WORKER_BINDINGS_B64 ?? "";
const EXPECTED_ACCOUNT = "b348dbb1c44604771fe12727de99b560";
const PROTECTED = new Map([
  ["db0a27e3-898c-4116-8730-7bd1da0a1a10", "MAIN_STAGING"],
  ["9123b4c4-49b5-411a-a583-a1b3d65aab0d", "KNOWN_GOOD_ROUNDTRIP"],
]);

assert.equal(ACCOUNT, EXPECTED_ACCOUNT, "Unexpected Cloudflare account");
assert.ok(D1_TOKEN, "D1 read-only token is required");
assert.ok(WORKER_BINDINGS_B64, "Worker binding inventory from diagnostic-readonly job is required");

async function api(path, token = D1_TOKEN, init = {}) {
  const response = await fetch(API + path, { ...init, signal: AbortSignal.timeout(20000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success !== true) throw new Error(`Cloudflare API failure HTTP ${response.status}; path=${path}; ${(body.errors ?? []).map(x => x.code ?? x.message).join(",")}`);
  return body;
}
function assertSelect(sql) {
  const s=sql.trim();
  assert.match(s,/^SELECT\b/i,"Only SELECT is permitted");
  assert.ok(!s.includes(";") && !/--|\/\*/.test(s),"Multiple statements/comments forbidden");
  assert.doesNotMatch(s,/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\b/i);
}
async function query(id, sql) {
  assertSelect(sql);
  const r=await api(`/accounts/${ACCOUNT}/d1/database/${id}/query`,D1_TOKEN,{method:"POST",body:JSON.stringify({sql,params:[]})});
  assert.ok(r.result?.length===1 && r.result[0].success===true,"D1 query unsuccessful");
  const meta=r.result[0].meta ?? {};
  assert.equal(Number(meta.rows_written ?? 0),0,"Query reported rows written");
  assert.notEqual(meta.changed_db,true,"Query reported DB mutation");
  return r.result[0].results ?? [];
}
async function listAllDatabases() {
  const all=[];
  for(let p=1;p<=20;p++){
    const r=await api(`/accounts/${ACCOUNT}/d1/database?page=${p}&per_page=100`);
    assert.ok(Array.isArray(r.result),"D1 inventory response invalid");
    all.push(...r.result);
    if(p>=Number(r.result_info?.total_pages ?? 1)) return all;
  }
  throw new Error("D1 inventory pagination exceeded safe limit");
}
function workerBindings() {
  const rows=JSON.parse(Buffer.from(WORKER_BINDINGS_B64,"base64").toString("utf8"));
  assert.ok(Array.isArray(rows),"Worker binding inventory is not a JSON array");
  const map=new Map();
  for(const x of rows){
    assert.ok(typeof x.databaseId==="string" && x.databaseId.length>0,"Worker binding database_id missing");
    const a=map.get(x.databaseId) ?? [];
    a.push({worker:x.worker,binding:x.binding ?? null});
    map.set(x.databaseId,a);
  }
  return map;
}
async function repoReferences(root, database) {
  const found=[];
  async function walk(dir){
    for(const ent of await readdir(dir,{withFileTypes:true})){
      if([".git","node_modules","build","dist"].includes(ent.name)) continue;
      const p=join(dir,ent.name);
      if(ent.isDirectory()){await walk(p);continue;}
      if(!/\.(yml|yaml|json|toml|sql|mjs|js|ts|kt|md|properties)$/.test(ent.name)) continue;
      const content=await readFile(p,"utf8").catch(()=> "");
      if(content.includes(database.uuid)||content.includes(database.name))
        found.push({path:relative(root,p),matches:[...(content.includes(database.uuid)?["uuid"]:[]),...(content.includes(database.name)?["name"]:[])]});
    }
  }
  await walk(root); return found;
}
async function audit(db, bindings, root){
  const identity=await api(`/accounts/${ACCOUNT}/d1/database/${db.uuid}`);
  assert.equal(identity.result.uuid,db.uuid,"D1 UUID changed during audit");
  assert.equal(identity.result.name,db.name,"D1 name changed during audit");
  const workerRefs=bindings.get(db.uuid) ?? [];
  const objects=await query(db.uuid,"SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name");
  const tables=objects.filter(x=>x.type==="table" && !x.name.startsWith("_cf_"));
  const counts={}; let total=0;
  const columnsByTable={};
  for(const t of tables){
    assert.match(t.name,/^[A-Za-z_][A-Za-z0-9_]*$/);
    const cols=await query(db.uuid,`SELECT name,type,"notnull" AS notnull_flag,dflt_value,pk FROM pragma_table_info('${t.name}') ORDER BY cid`);
    columnsByTable[t.name]=cols;
    const rows=await query(db.uuid,`SELECT COUNT(*) AS count FROM "${t.name}"`);
    const n=Number(rows[0]?.count ?? NaN);
    assert.ok(Number.isSafeInteger(n)&&n>=0,`Invalid row count for ${t.name}`);
    counts[t.name]=n; total+=n;
  }
  let foreignKeyCheck={status:"NOT_VERIFIED",violations:null,error:null};
  try {
    const violations=await query(db.uuid,"SELECT * FROM pragma_foreign_key_check");
    foreignKeyCheck={status:violations.length===0?"PASS":"FAIL",violations:violations.length,error:null};
  } catch(e) {
    foreignKeyCheck={status:"UNAVAILABLE",violations:null,error:String(e?.message??e).slice(0,300)};
  }
  const securityDimensions={};
  const securityTables=new Set(["auth_principals","auth_sessions","device_registry","owner_bootstrap","store_grants","security_audit_events","audit_events"]);
  const safeDimensionNames=new Set(["role","status","state","revoked","is_revoked","consumed","is_consumed","store_id","scope"]);
  for(const [table,cols] of Object.entries(columnsByTable)){
    if(!securityTables.has(table)) continue;
    const present=cols.map(c=>c.name).filter(c=>safeDimensionNames.has(c));
    const dimensions={};
    for(const column of present){
      assert.match(column,/^[A-Za-z_][A-Za-z0-9_]*$/);
      const grouped=await query(db.uuid,`SELECT "${column}" AS value,COUNT(*) AS count FROM "${table}" GROUP BY "${column}" ORDER BY count DESC,value LIMIT 50`);
      dimensions[column]=grouped.map(row=>({value:row.value===null?null:String(row.value).slice(0,80),count:Number(row.count)}));
    }
    securityDimensions[table]={rowCount:counts[table],dimensions};
  }
  let migrations=[], migrationStatus="NOT_PRESENT";
  if(tables.some(t=>t.name==="d1_migrations")){
    migrations=(await query(db.uuid,"SELECT name FROM d1_migrations ORDER BY name")).map(x=>x.name);
    migrationStatus="READ";
  }
  let foreignKeyCheck="NOT_RUN";
  // SQLite PRAGMA is intentionally not executed through the SELECT-only endpoint.
  const refs=await repoReferences(root,db);
  const isDisposable=db.name.startsWith("faneva-v2-disposable-");
  const protectedReason=PROTECTED.get(db.uuid) ?? null;
  let verdict="HOLD";
  if(protectedReason || workerRefs.length) verdict="KEEP";
  else if(!isDisposable) verdict="OUT_OF_SCOPE";
  const unknown=[];
  if(!protectedReason && !workerRefs.length) unknown.push("external consumers not discoverable from Cloudflare Worker bindings or repository text");
  unknown.push("backup existence, checksum, and restore proof not verified");
  unknown.push("scheduled/external integrations and operator-held recovery dependencies not provable");
  return {name:db.name,uuid:db.uuid,createdAt:db.created_at??null,verdict,protectedReason,workerBindings:workerRefs,
    schema:{objects:objects.map(({type,name,tbl_name,sql})=>({type,name,table:tbl_name,definition:sql})),tableCount:tables.length},
    migrations:{status:migrationStatus,applied:migrations},data:{totalRows:total,tableCounts:counts},
    repositoryReferences:refs,foreignKeyIntegrity:foreignKeyCheck,securityDimensions,columnsByTable,unknowns:unknown,
    deletionEligible:false};
}
async function main(){
  const root=process.cwd();
  const [dbs,bindings]=await Promise.all([listAllDatabases(),Promise.resolve(workerBindings())]);
  const selected=dbs.filter(d=>d.name?.startsWith("faneva-v2-disposable-")||PROTECTED.has(d.uuid));
  assert.ok(selected.length>0,"No target D1 databases found");
  const names=new Map(),ids=new Map();
  for(const d of selected){
    if(names.has(d.name)&&names.get(d.name)!==d.uuid) throw new Error(`Duplicate D1 name conflict: ${d.name}`);
    if(ids.has(d.uuid)&&ids.get(d.uuid)!==d.name) throw new Error(`UUID reused by different D1 names: ${d.uuid}`);
    names.set(d.name,d.uuid); ids.set(d.uuid,d.name);
  }
  const results=[];
  for(const d of selected) results.push(await audit(d,bindings,root));
  const report={audit:"UNIFIED_DISPOSABLE_D1_DEEP_AUDIT",accountId:EXPECTED_ACCOUNT,inventoryCount:dbs.length,
    auditedCount:results.length,summary:{KEEP:results.filter(x=>x.verdict==="KEEP").length,HOLD:results.filter(x=>x.verdict==="HOLD").length,
      OUT_OF_SCOPE:results.filter(x=>x.verdict==="OUT_OF_SCOPE").length},results,
    safety:{mode:"SELECT_ONLY",noD1Writes:true,noMigrations:true,noWorkerDeployments:true,noSecretsChanged:true,noDeletion:true,
      backupRestoreVerified:false,externalDependenciesFullyProven:false,deleteCandidatesIssued:0}};
  await writeFile("unified-disposable-d1-deep-audit.json",JSON.stringify(report,null,2)+"\n");
  const lines=["## Unified Disposable D1 Deep Audit","",`- Inventory: ${dbs.length}; audited: ${results.length}`,
    `- KEEP: ${report.summary.KEEP}; HOLD: ${report.summary.HOLD}; OUT_OF_SCOPE: ${report.summary.OUT_OF_SCOPE}`,"",
    "| Database | UUID | Verdict | Rows | Worker bindings | Repo refs |","|---|---|---:|---:|---:|---:|",
    ...results.map(x=>`| ${x.name} | ${x.uuid} | ${x.verdict} | ${x.data.totalRows} | ${x.workerBindings.length} | ${x.repositoryReferences.length} |`),
    "","**Safety:** SELECT_ONLY. No D1 writes, migrations, deployment, secret changes, or deletion.",
    "**Decision limit:** No database receives DELETE CANDIDATE. Backup/restore and external dependencies remain unverified; unprotected databases are HOLD."];
  await writeFile(process.env.GITHUB_STEP_SUMMARY,lines.join("\n")+"\n");
  console.log("UNIFIED_D1_AUDIT=PASS");
  console.log(JSON.stringify(report.summary));
}
main().catch(e=>{console.error(e instanceof Error?e.stack:String(e));process.exitCode=1;});
