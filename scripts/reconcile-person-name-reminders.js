"use strict";

// Separate opt-in post-003 maintenance. Never sends messages; never runs on
// normal startup. Every query uses the explicit target-verified CLI connection.
const {parseArgs}=require("node:util");
const {createHash}=require("node:crypto");
const migration=require("../database/migrations/003_person_names");
const requireCondition=(ok,message)=>{if(!ok)throw new Error(message);};
async function candidates(query,mapping){
  const ids=[];
  for(const person of mapping.Specialist.values()){
    if(person.original_full_name===person.full_name)continue;
    const rows=await query("SELECT consultation_id FROM Consultation WHERE specialist_id=? AND status IN ('Запланована','Підтверджена') AND consultation_date>NOW() ORDER BY consultation_id",[person.id]);
    for(const row of rows)ids.push({id:Number(row.consultation_id),specialistId:person.id});
  }
  return ids;
}
async function classify(conn,id,service,lock=false){
  const context=await service.reminderContext(conn,id);
  const desired=service.buildReminders(context,false);
  if(!desired.length)return "unchanged";
  const rows=await conn.query("SELECT reminder_id,reminder_type,channel,message_text,dispatch_state,DATE_FORMAT(scheduled_at,'%Y-%m-%d %H:%i:%s') AS scheduled_at FROM Reminder WHERE consultation_id=? AND dispatch_state IN ('ready','claimed') AND delivery_status IN ('Очікує','Помилка') ORDER BY reminder_id"+(lock?" FOR UPDATE":""),[id]);
  // Old/unverified, claimed and overdue tasks are not touched by targeted
  // maintenance; normal existing recovery/review remains responsible.
  if(rows.some(r=>r.dispatch_state!=="ready"||r.scheduled_at==null||r.scheduled_at<context.now_sql))return "review";
  const stale=rows.some(row=>{
    const goal=desired.find(d=>d.reminder_type===row.reminder_type);
    return goal&&goal.scheduled_at>=context.now_sql&&row.scheduled_at===goal.scheduled_at&&row.channel===goal.channel&&row.message_text!==goal.message_text;
  });
  return stale?"eligible":"unchanged";
}
async function protectedSnapshot(query){
  const rows=await query("SELECT reminder_id,SHA2(CAST(JSON_ARRAY(reminder_id,consultation_id,reminder_type,channel,sent_time,delivery_status,message_text,dispatch_state,scheduled_at,attempt_started_at,simulated_at,attempt_count,claim_token,active_dispatch) AS CHAR CHARACTER SET utf8mb4),256) AS digest FROM Reminder WHERE delivery_status='Надіслано' OR dispatch_state IN ('unknown','cancelled','claimed') OR scheduled_at IS NULL OR scheduled_at<NOW() ORDER BY reminder_id");
  return new Map(rows.map(r=>[r.reminder_id,r.digest]));
}
async function main(argv){
  const {values:v}=parseArgs({args:argv,options:{database:{type:"string"},mapping:{type:"string"},check:{type:"boolean"},apply:{type:"boolean"},"backup-confirmed":{type:"boolean"},"writers-stopped":{type:"boolean"},help:{type:"boolean"}}});
  if(v.help){console.log("node scripts/reconcile-person-name-reminders.js --database NAME --mapping PRIVATE_JSON --check\nnode scripts/reconcile-person-name-reminders.js --database NAME --mapping PRIVATE_JSON --apply --backup-confirmed --writers-stopped\nNo external delivery. .env is not read.");return;}
  requireCondition(Boolean(v.check)!==Boolean(v.apply),"Choose exactly one of --check or --apply");
  requireCondition(/^[A-Za-z0-9_]{1,64}$/.test(v.database||"")&&v.mapping,"Explicit database and confirmed mapping required");
  requireCondition(!v.apply||(v["backup-confirmed"]&&v["writers-stopped"]),"--apply requires --backup-confirmed and --writers-stopped");
  requireCondition(process.env.DB_USER&&process.env.DB_PASSWORD!==undefined,"Explicit DB_USER and DB_PASSWORD required; .env is not read");
  const port=Number(process.env.DB_PORT||3306);requireCondition(Number.isInteger(port)&&port>0&&port<=65535,"Invalid DB_PORT");
  const mapping=migration.readMapping(v.mapping,v.database);
  const connection=await require("mysql2/promise").createConnection({host:process.env.DB_HOST||"127.0.0.1",port,user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:v.database,charset:"utf8mb4",connectTimeout:10000});
  const query=async(sql,args=[]) => (await connection.query(sql,args))[0],adapter={query};
  const lock="psychologist-003:"+createHash("sha256").update(v.database.toLowerCase()).digest("hex").slice(0,40);
  let locked=false,poolModule;
  try{
    const [target]=await query("SELECT DATABASE() AS db,VERSION() AS version");
    const version=/^(\d+)\.(\d+)\.(\d+)/.exec(target.version);
    requireCondition(String(target.db).toLowerCase()===v.database.toLowerCase()&&version&&!/MariaDB/i.test(target.version)&&(+version[1]>8||(+version[1]===8&&(+version[2]>0||+version[3]>=16))),"MySQL 8.0.16+ and explicit target required");
    if(v.apply){locked=Number((await query("SELECT GET_LOCK(?,0) AS ok",[lock]))[0].ok)===1;requireCondition(locked,"Migration already running");}
    await require("../database/migrations/002_reminder_dispatch").assertReady(query);
    await migration.assertReady(query);
    await migration.verifyMapping(query,await migration.inspect(query),mapping,{fullyPopulated:true});
    // Helpers use the supplied adapter only; importing them must not load dotenv.
    const oldSkip=process.env.PSYCHOLOGIST_SKIP_DOTENV,oldName=process.env.DB_NAME;
    let service,booking;
    try{
      process.env.PSYCHOLOGIST_SKIP_DOTENV="1";process.env.DB_NAME=v.database;
      service=require("../services/reminderService");
      booking=require("../services/bookingService");
      poolModule=require("../db/connection");
    }finally{
      if(oldSkip===undefined)delete process.env.PSYCHOLOGIST_SKIP_DOTENV;else process.env.PSYCHOLOGIST_SKIP_DOTENV=oldSkip;
      if(oldName===undefined)delete process.env.DB_NAME;else process.env.DB_NAME=oldName;
    }
    const before=v.apply?await protectedSnapshot(query):null,counts={eligible:0,review:0,unchanged:0,updated:0};
    for(const candidate of await candidates(query,mapping)){
      if(v.check){counts[await classify(adapter,candidate.id,service)]++;continue;}
      await connection.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
      await connection.beginTransaction();
      try{
        const {consultation}=await booking.lockExisting(adapter,candidate.id);
        requireCondition(Number(consultation.specialist_id)===candidate.specialistId,"Consultation owner changed; stop and inspect");
        const state=await classify(adapter,candidate.id,service,true);counts[state]++;
        if(state==="eligible"){
          // Existing non-forced reconciliation understands sent and uncertain
          // claims, invalidates only stale ready tasks and preserves messages.
          await service.syncRemindersForConsultation(adapter,candidate.id);
          counts.updated++;
        }
      }catch(error){await connection.rollback();throw error;}
      await connection.commit(); // uncertain result: inspect before retrying
    }
    if(before){
      const after=await protectedSnapshot(query);
      requireCondition([...before].every(([id,digest])=>after.get(id)===digest),"Unexpected protected reminder change; stop and inspect");
    }
    console.log("Target: "+target.db+"; mode: "+(v.check?"read-only":"apply")+"; future consultations "+JSON.stringify(counts));
    console.log("Existing sent/unknown/history retained; no delivery attempted.");
  }finally{try{if(locked)await query("SELECT RELEASE_LOCK(?)",[lock]);}finally{await connection.end();if(poolModule)await poolModule.closePool().catch(()=>{});}}
}
if(require.main===module)main(process.argv.slice(2)).catch(err=>{
  console.error(err.code||err.message);
  console.error("Keep writers stopped after apply errors; inspect with --check. No automatic replay.");
  process.exitCode=1;
});
module.exports={main};
