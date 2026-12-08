// Offline Cloudflare D1 Query API mock. No network access is performed.
const DB_NAME = "faneva-v2-disposable-20261121";
const DB_ID = "6463c2a0-62bd-4ca7-834c-e5fedd8e5d98";
const ACCOUNT = "b348dbb1c44604771fe12727de99b560";
const schema = [
  {type:"table",name:"parent",tbl_name:"parent",sql:"CREATE TABLE parent (tenant TEXT NOT NULL, code INTEGER NOT NULL, PRIMARY KEY (tenant, code)) WITHOUT ROWID"},
  {type:"table",name:"records",tbl_name:"records",sql:"CREATE TABLE records (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL, payload BLOB, optional_text TEXT, label TEXT NOT NULL, generated_lower TEXT GENERATED ALWAYS AS (lower(label)) STORED, FOREIGN KEY (tenant) REFERENCES tenants(name))"},
  {type:"table",name:"tenants",tbl_name:"tenants",sql:"CREATE TABLE tenants (name TEXT PRIMARY KEY)"},
  {type:"table",name:"empty_table",tbl_name:"empty_table",sql:"CREATE TABLE empty_table (id INTEGER PRIMARY KEY, note TEXT)"},
  {type:"table",name:"audit_log",tbl_name:"audit_log",sql:"CREATE TABLE audit_log (message TEXT)"},
  {type:"view",name:"record_labels",tbl_name:"record_labels",sql:"CREATE VIEW record_labels AS SELECT id, generated_lower FROM records"},
  {type:"trigger",name:"records_audit",tbl_name:"records",sql:"CREATE TRIGGER records_audit AFTER INSERT ON records BEGIN INSERT INTO audit_log(message) VALUES ('inserted:' || NEW.id); END"}
];
const columns = {
 parent:[["tenant",0,1],["code",0,2]],
 records:[["id",0,1],["tenant",0,0],["payload",0,0],["optional_text",0,0],["label",0,0],["generated_lower",3,0]],
 tenants:[["name",0,1]],
 empty_table:[["id",0,1],["note",0,0]],
 audit_log:[["message",0,0]]
};
const rows = {
 parent:[["'tenant-a'","1"],["'tenant-a'","2"]],
 records:[["1","'tenant-a'","X'00FF10'","NULL","'MiXeD O''Reilly'"],["2","'tenant-a'","X''","'line one\nline two'","'SECOND'"]],
 tenants:[["'tenant-a'"]],
 empty_table:[],
 audit_log:[["'fixture-loaded'"]]
};
let sequenceReads=0;
const names = {parent:["tenant","code"],records:["id","tenant","payload","optional_text","label"],tenants:["name"],empty_table:["id","note"],audit_log:["message"]};
function response(result, status=200) {
 return new Response(JSON.stringify({success:status===200,result}),{status,headers:{"content-type":"application/json"}});
}
globalThis.fetch = async (input, init={}) => {
 const url=String(input);
 if (!url.startsWith("https://api.cloudflare.com/client/v4/accounts/"+ACCOUNT+"/d1/database/"))
   return response({errors:["unexpected URL"]},404);
 if (url.endsWith("/"+DB_ID) && (!init.method || init.method==="GET"))
   return response({uuid:DB_ID,name:DB_NAME});
 if (!url.endsWith("/"+DB_ID+"/query") || init.method!=="POST")
   return response({errors:["unexpected endpoint"]},404);
 if (!String(init.headers?.authorization||"").startsWith("Bearer "))
   return response({errors:["missing auth"]},401);
 const {sql,params=[]}=JSON.parse(init.body||"{}");
 const directPragma = /^PRAGMA\\s+table_xinfo\\("((?:""|[^"])*)"\\)$/i.exec(sql.trim());
 const isSelect = /^SELECT\\b/i.test(sql.trim()) && !/;|--|\\*\\//.test(sql) &&
   !/\\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|TRUNCATE|VACUUM|ATTACH|DETACH|REINDEX|PRAGMA)\\b/i.test(sql);
 if (!isSelect && !directPragma)
   return response({errors:["query is outside the read-only allowlist"]},400);
 let result=[];
 if (/FROM sqlite_master/i.test(sql)) result=schema;
 else {
  const pragma=directPragma;
  const nul=sql.match(/SELECT 1 AS found FROM "((?:""|[^"])*)"/i);
  const count=sql.match(/SELECT COUNT\(\*\) AS n FROM "((?:""|[^"])*)"/i);
  const page=sql.match(/FROM "((?:""|[^"])*)" ORDER BY /i);
  if (pragma) {
   const t=pragma[1].replaceAll('""','"');
   result=(columns[t]||[]).map(([name,hidden,pk],cid)=>({cid,name,type:"TEXT",notnull:0,dflt_value:null,pk,hidden}));
  } else if (nul) result=[];
  else if (count) {
   const t=count[1].replaceAll('""','"');
   result=[{n:(rows[t]||[]).length}];
  } else if (page) {
   const t=page[1].replaceAll('""','"');
   const offset=Number(params[1]||0), limit=Number(params[0]||50);
   result=(rows[t]||[]).slice(offset,offset+limit).map(row=>{
    const out={}; row.forEach((v,i)=>out["c"+i]=v); return out;
   });
  } else if (/FROM sqlite_sequence/i.test(sql)) {
   sequenceReads++;
   const seq=(process.env.MOCK_D1_SEQUENCE_MUTATE==="1" && sequenceReads>1) ? "10" : "9";
   result=[{name_sql:"'records'",seq_sql:seq}];
  } else {
   return response({errors:["unhandled SELECT: "+sql]},400);
  }
 }
 return response([{success:true,results:result}]);
};
