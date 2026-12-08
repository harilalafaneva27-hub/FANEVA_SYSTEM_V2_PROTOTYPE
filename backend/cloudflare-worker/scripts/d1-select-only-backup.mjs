import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { once } from "node:events";

const API = "https://api.cloudflare.com/client/v4";
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const DB_NAME = "faneva-v2-disposable-20261121";
const DB_ID = "6463c2a0-62bd-4ca7-834c-e5fedd8e5d98";
const OUTPUT = process.argv[2];
const MANIFEST = process.argv[3];
const PAGE_SIZE = 50;
assert.equal(ACCOUNT, "b348dbb1c44604771fe12727de99b560");
assert.ok(TOKEN && OUTPUT && MANIFEST);

function selectOnly(sql) {
  const s = sql.trim();
  assert.match(s, /^SELECT\b/i, "Only SELECT is allowed against D1");
  assert.ok(!s.includes(";") && !/--|\/\*/.test(s), "Multiple statements/comments forbidden");
  assert.doesNotMatch(s, /\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\b/i,
    "Mutating/stateful SQL forbidden");
}
async function request(path, init = {}) {
  const response = await fetch(API + path, { ...init, headers: {
    authorization: "Bearer " + TOKEN, "content-type": "application/json", ...(init.headers || {})
  }, signal: AbortSignal.timeout(30000) });
  const body = await response.json().catch(() => ({}));
  assert.ok(response.ok && body.success === true, "Cloudflare API failed: HTTP " + response.status);
  return body.result;
}
async function query(sql, params = []) {
  selectOnly(sql);
  const result = await request("/accounts/" + ACCOUNT + "/d1/database/" + DB_ID + "/query", {
    method: "POST", body: JSON.stringify({sql, params})
  });
  assert.ok(Array.isArray(result) && result.length === 1 && result[0].success === true, "D1 SELECT failed");
  return result[0].results || [];
}
const qi = s => '"' + String(s).replaceAll('"','""') + '"';
const hashRow = (h, s) => { h.update(s); h.update("\n"); };
async function write(stream, value) {
  if (!stream.write(value)) await once(stream, "drain");
}
async function main() {
  const db = await request("/accounts/" + ACCOUNT + "/d1/database/" + DB_ID);
  assert.equal(db.uuid, DB_ID);
  assert.equal(db.name, DB_NAME);
  const schema = await query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY type,name");
  const tables = schema.filter(x => x.type === "table");
  assert.ok(tables.every(x => typeof x.sql === "string" && x.sql.trim()), "Table without CREATE SQL");
  assert.ok(!tables.some(x => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(x.sql)), "Virtual tables unsupported; refusing incomplete backup");
  const objects = schema.filter(x => ["table","index","view","trigger"].includes(x.type));
  const manifest = {format:"FANEVA_D1_SELECT_ONLY_SQL_V1",databaseName:DB_NAME,databaseId:DB_ID,
    accountId:ACCOUNT,exportedAt:new Date().toISOString(),pageSize:PAGE_SIZE,
    consistency:"two-pass content hash; D1 API has no multi-query snapshot transaction",
    schemaObjects:objects.map(({type,name,tbl_name,sql})=>({type,name,tbl_name,sql})),tables:{}};
  const out = createWriteStream(OUTPUT,{flags:"wx",mode:0o600});
  await write(out,"-- FANEVA D1 SELECT-only backup; exact target identity pinned.\nPRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n");
  for (const t of tables) await write(out,t.sql + ";\n");

  async function scanTable(table, destination, hash) {
    // Cloudflare D1 documents table-valued PRAGMA queries, but parameter binding for the PRAGMA argument is not guaranteed.
    // Escape the identifier as a SQL string literal; the table name also comes from sqlite_master and is quoted below.
    const pragmaTableName = "'" + String(table.name).replaceAll("'", "''") + "'";
    const info = await query("SELECT * FROM pragma_table_xinfo(" + pragmaTableName + ")");
    const cols = info.filter(c => Number(c.hidden || 0) === 0);
    assert.ok(cols.length > 0,"No ordinary columns in " + table.name);
    const names = cols.map(c=>String(c.name));
    // SQLite quote() truncates TEXT at an embedded NUL; fail closed rather than emit a lossy backup.
    const nulPredicate = names.map(c=>"(typeof("+qi(c)+")='text' AND instr("+qi(c)+",char(0))>0)").join(" OR ");
    if (nulPredicate) {
      const nulRows = await query("SELECT 1 AS found FROM "+qi(table.name)+" WHERE "+nulPredicate+" LIMIT 1");
      assert.equal(nulRows.length,0,"Embedded NUL in TEXT cannot be safely represented by quote(): "+table.name);
    }
    const pk = cols.filter(c=>Number(c.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk));
    const order = (pk.length ? pk : cols).map(c=>qi(c.name)).join(",");
    const projection = names.map((c,i)=>"quote("+qi(c)+") AS "+qi("c"+i)).join(",");
    const c = await query("SELECT COUNT(*) AS n FROM "+qi(table.name));
    const expected = Number(c[0] && c[0].n);
    assert.ok(Number.isSafeInteger(expected) && expected>=0,"Invalid row count: "+table.name);
    let offset=0,count=0;
    while(offset<expected) {
      const rows=await query("SELECT "+projection+" FROM "+qi(table.name)+" ORDER BY "+order+" LIMIT ? OFFSET ?",[PAGE_SIZE,offset]);
      assert.ok(rows.length>0 && rows.length<=PAGE_SIZE,"Invalid page for "+table.name);
      for(const row of rows) {
        const values=names.map((_,i)=>row["c"+i]);
        assert.ok(values.every(v=>typeof v==="string"),"Unexpected SQL literal type in "+table.name);
        const line="INSERT INTO "+qi(table.name)+" ("+names.map(qi).join(",")+") VALUES ("+values.join(",")+");\n";
        if(destination) await write(destination,line);
        if(hash) hashRow(hash,line);
        count++;
      }
      offset+=rows.length;
    }
    assert.equal(count,expected,"Row count changed while scanning "+table.name);
    return count;
  }

  const firstHash=createHash("sha256");
  for(const t of tables) manifest.tables[t.name]=await scanTable(t,out,firstHash);
  const hasAutoincrement=tables.some(t=>/AUTOINCREMENT/i.test(t.sql));
  let firstSequence=[];
  async function readSequence() {
    const seq=await query("SELECT quote(name) AS name_sql, quote(seq) AS seq_sql FROM sqlite_sequence ORDER BY name");
    for(const row of seq) {
      assert.ok(typeof row.name_sql==="string" && typeof row.seq_sql==="string","Invalid sqlite_sequence row");
    }
    return seq;
  }
  function hashSequence(hash, seq) {
    hashRow(hash,"sqlite_sequence");
    for(const row of seq) hashRow(hash,row.name_sql+","+row.seq_sql);
  }
  if(hasAutoincrement) {
    firstSequence=await readSequence();
    hashSequence(firstHash,firstSequence);
    manifest.sqliteSequence=firstSequence.length;
    await write(out,"DELETE FROM sqlite_sequence;\\n");
    for(const row of firstSequence) {
      await write(out,"INSERT INTO sqlite_sequence(name,seq) VALUES ("+row.name_sql+","+row.seq_sql+");\\n");
    }
  }
  await write(out,"COMMIT;\\n");
  for(const o of schema.filter(x=>["index","view","trigger"].includes(x.type) && x.sql)) await write(out,o.sql+";\n");
  await new Promise((resolve,reject)=>out.end(err=>err?reject(err):resolve()));

  const secondHash=createHash("sha256");
  for(const t of tables) {
    const n=await scanTable(t,null,secondHash);
    assert.equal(n,manifest.tables[t.name],"Row count changed between scans: "+t.name);
  }
  if(hasAutoincrement) {
    const secondSequence=await readSequence();
    hashSequence(secondHash,secondSequence);
    assert.deepEqual(secondSequence,firstSequence,"sqlite_sequence changed during export; backup rejected");
  }
  assert.equal(secondHash.digest("hex"),firstHash.digest("hex"),"D1 contents changed during export; backup rejected");
  const schemaAgain=await query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY type,name");
  assert.deepEqual(schemaAgain,schema,"D1 schema changed during export; backup rejected");
  const fs=await import("node:fs/promises");
  manifest.contentSha256=createHash("sha256").update(await fs.readFile(OUTPUT)).digest("hex");
  await fs.writeFile(MANIFEST,JSON.stringify(manifest,null,2)+"\n",{flag:"wx",mode:0o600});
  console.log("SELECT_ONLY_EXPORT=PASS");
  console.log("D1_IDENTITY=PASS");
  console.log("TWO_PASS_CONTENT_STABILITY=PASS");
  console.log("APPLICATION_TABLES="+tables.length);
  console.log("APPLICATION_ROWS="+Object.values(manifest.tables).reduce((a,b)=>a+b,0));
}
main().catch(e=>{console.error(e.stack||String(e));process.exitCode=1;});
