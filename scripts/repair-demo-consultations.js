"use strict";

// Offline, owner-approved correction of exactly three old DEMONSTRATION
// records. No schema, ledger, links, notes, or automatic runtime repair.
const {parseArgs}=require("node:util");
const {createHash}=require("node:crypto");
const fs=require("node:fs"),path=require("node:path");
const mysql=require("mysql2/promise");
const guard=require("./seed-defense-fixtures");
const {NET_SQL,NET,LEDGER_JOIN,ANOMALY,END,FUTURE_DUE,REFUND,DEBT}=require("../services/reportingSql");

const UNPAID_REASON="Не оплачено вчасно";
const ORPHAN_REASON="Демонстраційний запис: зустріч скасовано замість незавершеного перенесення";
const tables=["Client","Specialist","ServiceType","Topic","Consultation","ConsultationTopic","Payment","Reminder"];
const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const check=(condition,message)=>{if(!condition)throw new Error(message);};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const sortedIds=ids=>[...ids].sort((a,b)=>a-b);
const digestPattern=/^[0-9a-f]{64}$/;
function parseIds(raw){
  check(typeof raw==="string"&&/^\d+,\d+,\d+$/.test(raw),"Exactly three explicit consultation IDs are required");
  const ids=raw.split(",").map(Number);
  check(ids.every(n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647)&&new Set(ids).size===3,"Invalid or duplicate ID");
  return sortedIds(ids);
}
function moneyCents(s){
  const m=/^(-?)(\d+)\.(\d{2})$/.exec(String(s));
  check(m,"Expected exact decimal amount");
  return (BigInt(m[2])*100n+BigInt(m[3]))*(m[1]?-1n:1n);
}
function settings(argv,env=process.env){
  const {values:v}=parseArgs({args:argv,options:{database:{type:"string"},check:{type:"boolean"},apply:{type:"boolean"},
    "backup-confirmed":{type:"boolean"},"writers-stopped":{type:"boolean"},"isolated-test":{type:"boolean"},
    "demo-confirmed":{type:"boolean"},ids:{type:"string"},plan:{type:"string"},help:{type:"boolean"}}});
  if(v.help)return {help:true};
  check(Boolean(v.check)!==Boolean(v.apply),"Choose exactly one of --check or --apply");
  const baseArgs=["--database",v.database||"",v.apply?"--apply":"--check"];
  for(const flag of ["backup-confirmed","writers-stopped","isolated-test"])if(v[flag])baseArgs.push("--"+flag);
  const target=guard.settings(baseArgs,env);
  check(typeof v.plan==="string"&&path.isAbsolute(v.plan),"Explicit absolute private --plan path required");
  const ids=v.ids===undefined?null:parseIds(v.ids);
  check(!v.apply||!ids,"Apply consumes the exact saved plan, not newly selected IDs");
  check(!(v.apply||ids)||v["demo-confirmed"],"Explicit --demo-confirmed required for demonstration correction");
  return {...target,ids,planFile:path.resolve(v.plan)};
}
function privatePlanPath(filename,create){
  const parent=fs.realpathSync(path.dirname(filename));
  const resolved=path.join(parent,path.basename(filename));
  const repo=fs.realpathSync(path.join(__dirname,"..")).toLowerCase();
  check(!resolved.toLowerCase().startsWith(repo+path.sep)&&resolved.toLowerCase()!==repo,"Keep the private correction plan outside the repository");
  if(create)check(!fs.existsSync(resolved),"Plan already exists; choose a fresh private filename");
  else {
    const stat=fs.lstatSync(resolved);
    check(stat.isFile()&&!stat.isSymbolicLink()&&stat.size<=65536,"Invalid plan file");
  }
  return resolved;
}
const one=async(q,sql,args=[]) => (await q(sql,args))[0];
async function readTarget(q,s){
  const db=await guard.assertTarget(q,s);
  const instance=await one(q,"SELECT @@server_uuid AS uuid,@@port AS port,@@datadir AS datadir");
  check(typeof instance.uuid==="string"&&instance.uuid.length>0&&typeof instance.datadir==="string","Expected identified MySQL instance");
  return {database:String(db).toLowerCase(),port:Number(instance.port),server:hash([instance.uuid,instance.datadir])};
}
function fingerprints(snap){
  return Object.fromEntries(tables.map(t=>[t,{count:snap[t].size,sha256:hash([...snap[t]])}]));
}
async function capture(q,locking){
  // When applying, each of the eight InnoDB tables is read FOR UPDATE in
  // this offline transaction; the operator must first stop other writers.
  const snapshot=await guard.snapshot(locking?(sql,args)=>q(sql+" FOR UPDATE",args):q);
  const consultations=await q("SELECT * FROM Consultation ORDER BY consultation_id"+(locking?" FOR UPDATE":""));
  return {snapshot,consultations,prints:fingerprints(snapshot)};
}
async function candidatesFor(q,ids){
  const anomalies=await q("SELECT c.consultation_id FROM Consultation c "+LEDGER_JOIN+" WHERE "+ANOMALY+" ORDER BY c.consultation_id");
  check(same(anomalies.map(r=>Number(r.consultation_id)),ids),"Exact selected IDs must equal all currently detected anomalous consultations");
  const rows=await q("SELECT c.consultation_id,c.status,c.agreed_price,c.agreed_duration_min,c.rescheduled_from_id,c.cancel_reason,c.reschedule_reason,"
    +"DATE_FORMAT(c.consultation_date,'%Y-%m-%d %H:%i:%s') AS start_at,("+END+"<=NOW()) AS ended,"+NET+" AS net,"
    +"(SELECT COUNT(*) FROM Consultation child WHERE child.rescheduled_from_id=c.consultation_id) AS children,"
    +"(SELECT COUNT(*) FROM Reminder rm WHERE rm.consultation_id=c.consultation_id) AS reminders,"
    +"(SELECT COUNT(*) FROM Payment p WHERE p.consultation_id=c.consultation_id OR p.origin_consultation_id=c.consultation_id) AS payments,"
    +"(SELECT COUNT(*) FROM Payment p WHERE p.consultation_id=c.consultation_id AND (p.origin_consultation_id IS NULL OR p.origin_consultation_id=c.consultation_id) AND p.payment_type='Передоплата' AND p.payment_date<=DATE(c.consultation_date)) AS advances "
    +"FROM Consultation c "+LEDGER_JOIN+" WHERE c.consultation_id IN (?) ORDER BY c.consultation_id",[ids]);
  check(rows.length===3&&same(rows.map(r=>Number(r.consultation_id)),ids),"Missing target consultation rows");
  let completed=0,orphan=0;
  const result=rows.map(r=>{
    const id=Number(r.consultation_id),net=moneyCents(r.net),price=moneyCents(r.agreed_price);
    check(Number(r.ended)===1&&r.rescheduled_from_id===null&&r.cancel_reason===null&&r.reschedule_reason===null&&
      Number(r.children)===0&&Number(r.reminders)===0&&price>0n,"Unsupported history, slot, or reason for consultation "+id);
    let cancelReason;
    if(r.status==="Проведена"&&net===0n&&Number(r.payments)===0&&Number(r.advances)===0){
      completed++;cancelReason=UNPAID_REASON;
    }else if(r.status==="Перенесена"&&net>0n&&net<price&&Number(r.payments)===1&&Number(r.advances)===1){
      orphan++;cancelReason=ORPHAN_REASON;
    }else throw new Error("Unsupported demonstration anomaly: "+id);
    return {id,status:r.status,start:r.start_at,duration:Number(r.agreed_duration_min),price:String(r.agreed_price),net:String(r.net),payments:Number(r.payments),cancelReason};
  });
  check(completed===2&&orphan===1,"Expected two unpaid completed demonstration records and one incomplete transfer");
  return result;
}
async function createPlan(q,target,ids,current){
  const candidates=await candidatesFor(q,ids);
  const next={...current.snapshot,Consultation:new Map(current.snapshot.Consultation)};
  for(const candidate of candidates){
    const row=current.consultations.find(c=>Number(c.consultation_id)===candidate.id);
    check(row&&row.status===candidate.status&&hash(row)===current.snapshot.Consultation.get(String(candidate.id)),"Consultation snapshot mismatch");
    const corrected={...row,status:"Скасована",cancel_reason:candidate.cancelReason,active_slot:null};
    next.Consultation.set(String(candidate.id),hash(corrected));
  }
  return {version:1,target,candidates,before:current.prints,after:fingerprints(next)};
}
function exactKeys(v,keys){
  return v&&typeof v==="object"&&!Array.isArray(v)&&same(Object.keys(v),keys);
}
function validatePlan(plan,target){
  check(exactKeys(plan,["version","target","candidates","before","after"])&&plan.version===1&&same(plan.target,target),"Invalid or wrong-instance plan");
  check(Array.isArray(plan.candidates)&&plan.candidates.length===3,"Expected exactly three plan candidates");
  const ids=parseIds(plan.candidates.map(c=>c.id).join(","));
  check(same(ids,plan.candidates.map(c=>c.id)),"Candidate IDs must be sorted integers");
  let completed=0,orphan=0;
  for(const c of plan.candidates){
    check(exactKeys(c,["id","status","start","duration","price","net","payments","cancelReason"])&&
      /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(c.start)&&Number.isSafeInteger(c.duration)&&c.duration>0&&moneyCents(c.price)>0n,"Invalid candidate");
    if(c.status==="Проведена"&&c.cancelReason===UNPAID_REASON&&moneyCents(c.net)===0n&&c.payments===0)completed++;
    else if(c.status==="Перенесена"&&c.cancelReason===ORPHAN_REASON&&moneyCents(c.net)>0n&&moneyCents(c.net)<moneyCents(c.price)&&c.payments===1)orphan++;
    else throw new Error("Unsupported candidate in plan");
  }
  check(completed===2&&orphan===1,"Invalid candidate types");
  for(const moment of ["before","after"]){
    check(exactKeys(plan[moment],tables),"Malformed table fingerprints");
    for(const t of tables){
      const fingerprint=plan[moment][t];
      check(exactKeys(fingerprint,["count","sha256"])&&Number.isSafeInteger(fingerprint.count)&&fingerprint.count>=0&&digestPattern.test(fingerprint.sha256),"Invalid table fingerprint");
    }
  }
  for(const t of tables){
    check(plan.before[t].count===plan.after[t].count,"Plan must not add or delete records");
    if(t!=="Consultation")check(same(plan.before[t],plan.after[t]),"Plan must not alter any other table");
  }
  check(plan.before.Consultation.sha256!==plan.after.Consultation.sha256,"Expected actual status changes");
  return ids;
}
async function totals(q){
  const balances=await one(q,"SELECT COALESCE(SUM("+FUTURE_DUE+"),0.00) AS future_due,COALESCE(SUM("+REFUND+"),0.00) AS refund_due,COALESCE(SUM("+DEBT+"),0.00) AS legacy_due,COALESCE(SUM("+ANOMALY+"),0) AS anomalies FROM Consultation c "+LEDGER_JOIN);
  const payments=await one(q,"SELECT COUNT(*) AS payments,COALESCE(SUM("+NET_SQL+"),0.00) AS net FROM Payment");
  return {...balances,...payments};
}
async function verifiedAfter(q,plan,current){
  check(same(current.prints,plan.after),"Corrected table hashes differ from the exact approved plan");
  for(const candidate of plan.candidates){
    const row=current.consultations.find(c=>Number(c.consultation_id)===candidate.id);
    check(row&&row.status==="Скасована"&&row.cancel_reason===candidate.cancelReason&&row.active_slot===null,"Corrected row mismatch");
  }
  const metrics=await totals(q);
  check(Number(metrics.anomalies)===0,"Anomaly remains after correction");
  return metrics;
}
// Pure plan creation and plan verification on supplied explicitly opened
// connection. No private file is created by these testable operations.
async function runRepair(connection,s,plan=null){
  const q=async(sql,args=[]) => (await connection.query(sql,args))[0];
  const target=await readTarget(q,s);
  const lock="psychologist-demo-repair:"+hash(target.database).slice(0,32);
  let locked=false,inTransaction=false;
  try{
    await guard.assertSchema(q);
    if(s.apply){
      locked=Number((await one(q,"SELECT GET_LOCK(?,0) AS ok",[lock])).ok)===1;
      check(locked,"Another demo correction is running");
      await q("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await connection.beginTransaction();
    }else{
      await q("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await q("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    }
    inTransaction=true;
    const current=await capture(q,s.apply);
    if(plan===null){
      check(!s.apply&&s.ids,"Explicit IDs required for initial read-only plan");
      const suggested=await createPlan(q,target,s.ids,current);
      const metrics=await totals(q);
      await connection.rollback();inTransaction=false;
      return {state:"ready",plan:suggested,before:metrics};
    }
    check(!s.ids,"Use saved plan without new IDs");
    const ids=validatePlan(plan,target);
    if(same(current.prints,plan.after)){
      const metrics=await verifiedAfter(q,plan,current);
      await connection.rollback();inTransaction=false;
      return {state:"already-corrected",changed:0,after:metrics};
    }
    check(same(current.prints,plan.before),"Database differs from approved plan; stop and inspect before continuing");
    const recomputed=await createPlan(q,target,ids,current);
    check(same(recomputed,plan),"Candidate preconditions or expected corrections changed");
    const before=await totals(q);
    if(!s.apply){
      await connection.rollback();inTransaction=false;
      return {state:"ready",changed:0,before};
    }
    for(const candidate of plan.candidates){
      const result=await q("UPDATE Consultation SET status='Скасована',cancel_reason=? WHERE consultation_id=? AND status=? AND cancel_reason IS NULL",
        [candidate.cancelReason,candidate.id,candidate.status]);
      check(result.affectedRows===1,"Candidate changed before update");
    }
    const after=await verifiedAfter(q,plan,await capture(q,true));
    check(before.payments===after.payments&&before.net===after.net&&before.future_due===after.future_due&&before.refund_due===after.refund_due&&
      moneyCents(after.legacy_due)===0n,"Unexpected financial change or clock boundary; no commit");
    await connection.commit();inTransaction=false;
    return {state:"corrected",changed:3,before,after,originalRowsPreserved:true};
  }catch(error){
    if(inTransaction)await connection.rollback().catch(()=>{});
    throw error;
  }finally{if(locked)await q("SELECT RELEASE_LOCK(?)",[lock]);}
}
async function main(argv){
  const s=settings(argv);if(s.help){
    console.log("Explicit local DB_HOST, DB_PORT, DB_USER, DB_PASSWORD; no .env. Read-only initial: --database Psychologist --check --ids ID1,ID2,ID3 --plan <absolute-private-new.json> --demo-confirmed. Recheck: --database Psychologist --check --plan <same.json>. Apply ONLY if the owner approved the exact demo corrections, backup verified and writers stopped: --database Psychologist --apply --plan <same.json> --demo-confirmed --backup-confirmed --writers-stopped. --isolated-test only on verified private test datadir.");
    return;
  }
  const filename=privatePlanPath(s.planFile,Boolean(s.ids));
  const plan=s.ids?null:JSON.parse(fs.readFileSync(filename,"utf8"));
  const connection=await mysql.createConnection({host:s.host,port:s.port,user:s.user,password:s.password,database:s.database,charset:"utf8mb4",dateStrings:true,connectTimeout:10000});
  try{
    const result=await runRepair(connection,s,plan);
    if(s.ids){
      fs.writeFileSync(filename,JSON.stringify(result.plan,null,2)+"\n",{flag:"wx",mode:0o600});
      const {plan:generated,...summary}=result;
      console.log(JSON.stringify({...summary,candidates:generated.candidates},null,2));
    }else console.log(JSON.stringify(result,null,2));
    return result;
  }finally{await connection.end();}
}
if(require.main===module)main(process.argv.slice(2)).catch(error=>{
  // Never print raw driver messages/SQL or plan rows with private data.
  console.error(error.code?"Database/argument error: "+error.code:error.message);
  console.error("After any apply error keep writers stopped and verify the exact plan and backup; never blindly repeat a COMMIT of unknown outcome.");
  process.exitCode=1;
});
module.exports={settings,parseIds,runRepair,UNPAID_REASON,ORPHAN_REASON};
