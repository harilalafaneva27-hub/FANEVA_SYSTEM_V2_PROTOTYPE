const DATABASE_NAME = "faneva-v2-disposable-47779880941-1";
const ADMIN_PRINCIPAL_ID = "usr_11b31593b8034784bd5ab330d91067a4";
const ADMIN_USERNAME = "rt_admin_fc45ef282054";
const enc = new TextEncoder();
const json = (body, status=200) => new Response(JSON.stringify(body), {
  status, headers: {"content-type":"application/json; charset=utf-8","cache-control":"no-store"},
});
const canonicalMetadata = value => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))));
async function hashHex(value) {
  const bytes = await crypto.subtle.digest("SHA-256", value);
  return [...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,"0")).join("");
}
async function verifyChain(db) {
  const [all, head] = await Promise.all([
    db.prepare("SELECT sequence,event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash FROM security_audit_events ORDER BY sequence").all(),
    db.prepare("SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1").first(),
  ]);
  if (!head) throw new Error("AUDIT_HEAD_INVALID");
  let previous = "0".repeat(64);
  const rows = all.results ?? [];
  for (let i=0;i<rows.length;i++) {
    const row=rows[i];
    if (Number(row.sequence)!==i+1 || row.previous_hash!==previous) throw new Error("AUDIT_CHAIN_INVALID");
    if (canonicalMetadata(JSON.parse(row.metadata_json))!==row.metadata_json) throw new Error("AUDIT_CHAIN_INVALID");
    const value=JSON.stringify(["FANEVA-SECURITY-AUDIT",1,row.event_id,row.event_type,Number(row.occurred_at),
      row.actor_principal_id??null,row.actor_device_id??null,row.target_device_id??null,row.request_id??null,
      row.outcome,row.metadata_json,previous]);
    const expected=await hashHex(enc.encode(value));
    if(expected!==row.event_hash) throw new Error("AUDIT_CHAIN_INVALID");
    previous=expected;
  }
  if(head.last_event_hash!==previous || Number(head.last_sequence)!==rows.length) throw new Error("AUDIT_CHAIN_INVALID");
  return rows.length;
}
async function perform(db) {
  const active=await db.prepare("SELECT principal_id,username_normalized FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE'").all();
  if((active.results??[]).length!==1) throw new Error("ADMIN_CARDINALITY_INVALID");
  const principalId=active.results[0].principal_id;
  const username=String(active.results[0].username_normalized??"");
  if(principalId!==ADMIN_PRINCIPAL_ID || username!==ADMIN_USERNAME) throw new Error("ADMIN_TARGET_NOT_APPROVED");
  const sessionState=await db.prepare(
    "SELECT COUNT(*) AS total,SUM(CASE WHEN d.device_id IS NOT NULL AND d.status='ACTIVE' AND s.device_key_version=d.key_version THEN 1 ELSE 0 END) AS revocable FROM auth_sessions s LEFT JOIN device_registry d ON d.device_id=s.device_id WHERE s.principal_id=? AND s.revoked_at IS NULL"
  ).bind(principalId).first();
  const sessionCount=Number(sessionState?.total);
  // Expired sessions remain unrevoked credentials. Revoke them too; only
  // device/key mismatches or missing device records block quarantine.
  if(!Number.isSafeInteger(sessionCount) || sessionCount<0 || sessionCount>5 ||
     Number(sessionState?.revocable ?? 0)!==sessionCount) throw new Error("ADMIN_SESSION_BASELINE_CHANGED");
  const head=await db.prepare("SELECT last_event_hash,last_sequence FROM security_audit_head WHERE singleton_id=1").first();
  if(!head || !/^[a-f0-9]{64}$/.test(head.last_event_hash)) throw new Error("AUDIT_HEAD_INVALID");

  const now = Math.floor(Date.now() / 1000);
  const occurredAt=now, eventId="evt_"+crypto.randomUUID(), eventType="ADMIN_TEST_PRINCIPAL_DISABLED", outcome="SUCCESS";
  const metadataJson=canonicalMetadata({principalId,reason:"DISPOSABLE_AUTHENTICATED_ROUNDTRIP_PREPARATION",scope:DATABASE_NAME,sessionsRevoked:sessionCount});
  const canonical=JSON.stringify(["FANEVA-SECURITY-AUDIT",1,eventId,eventType,occurredAt,null,null,null,null,outcome,metadataJson,head.last_event_hash]);
  const eventHash=await hashHex(enc.encode(canonical));
  let invalidPrevious=[...crypto.getRandomValues(new Uint8Array(32))].map(x=>x.toString(16).padStart(2,"0")).join("");
  if(invalidPrevious===head.last_event_hash) invalidPrevious="f".repeat(64);

  const disable=db.prepare(
    "UPDATE auth_principals SET status='DISABLED' WHERE principal_id=?1 AND role='ADMIN' AND status='ACTIVE' AND (SELECT COUNT(*) FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE')=1 AND (SELECT COUNT(*) FROM auth_sessions WHERE principal_id=?1 AND revoked_at IS NULL)=?2"
  ).bind(principalId,sessionCount);
  const revoke=db.prepare(
    "UPDATE auth_sessions SET revoked_at=?1 WHERE principal_id=?2 AND revoked_at IS NULL AND changes()=1"
  ).bind(occurredAt,principalId);
  // A failed guard deliberately supplies a bad previous_hash. The append-only
  // trigger aborts the D1 batch, rolling back both preceding updates.
  const append=db.prepare(
    "INSERT INTO security_audit_events(event_id,event_type,occurred_at,actor_principal_id,actor_device_id,target_device_id,request_id,outcome,metadata_json,previous_hash,event_hash) SELECT ?1,?2,?3,NULL,NULL,NULL,NULL,?4,?5,CASE WHEN changes()=?6 AND EXISTS(SELECT 1 FROM auth_principals WHERE principal_id=?7 AND role='ADMIN' AND status='DISABLED') THEN ?8 ELSE ?9 END,?10"
  ).bind(eventId,eventType,occurredAt,outcome,metadataJson,sessionCount,principalId,head.last_event_hash,invalidPrevious,eventHash);
  const result=await db.batch([disable,revoke,append]);
  // D1 meta.changes is not a reliable audit-INSERT success signal when
  // AFTER INSERT triggers update the audit head. The batch either commits
  // atomically or rejects; verify every durable effect with SELECT readback.
  if(!Array.isArray(result) || result.length!==3) throw new Error("ATOMIC_BATCH_RESULT_INVALID");

  const [principalAfter,sessionsAfter,eventAfter,activeAdminsAfter]=await Promise.all([
    db.prepare("SELECT COUNT(*) AS count FROM auth_principals WHERE principal_id=? AND role='ADMIN' AND status='DISABLED'").bind(principalId).first(),
    db.prepare("SELECT COUNT(*) AS count FROM auth_sessions WHERE principal_id=? AND revoked_at IS NULL").bind(principalId).first(),
    db.prepare("SELECT sequence,event_id,event_type,outcome,metadata_json FROM security_audit_events WHERE event_id=? AND event_type=? AND outcome='SUCCESS'").bind(eventId,eventType).all(),
    db.prepare("SELECT COUNT(*) AS count FROM auth_principals WHERE role='ADMIN' AND status='ACTIVE'").first(),
  ]);
  const appended=activeAdminsAfter && Number(principalAfter?.count)===1 &&
    Number(sessionsAfter?.count)===0 && Number(activeAdminsAfter.count)===0 &&
    Array.isArray(eventAfter?.results) && eventAfter.results.length===1 &&
    eventAfter.results[0].event_id===eventId && eventAfter.results[0].event_type===eventType &&
    eventAfter.results[0].outcome===outcome &&
    eventAfter.results[0].metadata_json===metadataJson;
  if(!appended) throw new Error("READBACK_FAILED");
  const fk=await db.prepare("PRAGMA foreign_key_check").all();
  if((fk.results??[]).length) throw new Error("FOREIGN_KEY_CHECK_FAILED");
  const chain=await verifyChain(db);
  if(Number(eventAfter.results[0].sequence)!==chain) throw new Error("AUDIT_CHAIN_READBACK_FAILED");
  return {alreadyDisabled:false,principalDisabled:1,sessionsRevoked:sessionCount,auditEventAppended:1,auditEventsVerified:chain,foreignKeyViolations:0};
}
export default {
  async fetch(request,env) {
    const url=new URL(request.url);
    if(request.method==="GET" && url.pathname==="/health") return json({ok:true,environment:"disposable-admin-quarantine-preview"});
    if(request.method!=="POST" || url.pathname!=="/__internal/disable-admin") return json({error:"NOT_FOUND"},404);
    if(!env.DISPOSABLE_ADMIN_DISABLE_TOKEN || request.headers.get("authorization")!=="Bearer "+env.DISPOSABLE_ADMIN_DISABLE_TOKEN) return json({error:"UNAUTHORIZED"},401);
    try { return json({ok:true,targetDatabase:DATABASE_NAME,...await perform(env.DB)}); }
    catch(error) {
      const code=error instanceof Error?error.message:"UNKNOWN";
      const safe=new Set(["ADMIN_CARDINALITY_INVALID","ADMIN_TARGET_NOT_APPROVED","ADMIN_SESSION_BASELINE_CHANGED","AUDIT_HEAD_INVALID","AUDIT_CHAIN_INVALID","ATOMIC_BATCH_RESULT_INVALID","AUDIT_CHAIN_READBACK_FAILED","READBACK_FAILED","FOREIGN_KEY_CHECK_FAILED"]);
      return json({error:safe.has(code)?code:"ATOMIC_ADMIN_DISABLE_FAILED"},409);
    }
  }
};
