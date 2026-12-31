"use strict";

const { randomUUID } = require("node:crypto");
const { runDBCommand, runDBTransaction } = require("../db/connection");
const { transaction, isActive, isBusinessError } = require("./businessRules");
const { lockExisting } = require("./bookingService");
const senderStub = require("./senderStub");
const {logError}=require("../utils/respond");

const CHANNEL = {Телефон:"SMS",Telegram:"Telegram",Email:"Email"};
const TYPES = ["За добу","За годину"];
const STATE_LABEL = {claimed:"Обробляється",cancelled:"Скасовано",unknown:"Невідомий результат"};
const stateLabel = r=>STATE_LABEL[r.dispatch_state] || (r.scheduled_at==null && r.delivery_status!=="Надіслано" ? "Старе (неактуальне)" : r.delivery_status);

// SQL wall clock and DATETIME arithmetic match the booking system, including
// the exact offset boundary. No JS UTC/DST conversions in scheduling.
async function context(conn,id){
  const [row]=await conn.query(`SELECT c.consultation_id,c.status,c.meeting_place,
    DATE_FORMAT(c.consultation_date,'%Y-%m-%d %H:%i:%s') AS start_sql,
    DATE_FORMAT(c.consultation_date,'%d.%m.%Y о %H:%i') AS start_label,
    DATE_FORMAT(DATE_SUB(c.consultation_date,INTERVAL 24 HOUR),'%Y-%m-%d %H:%i:%s') AS day_at,
    DATE_FORMAT(DATE_SUB(c.consultation_date,INTERVAL 1 HOUR),'%Y-%m-%d %H:%i:%s') AS hour_at,
    DATE_FORMAT(NOW(),'%Y-%m-%d %H:%i:%s') AS now_sql,
    cl.phone,cl.email,cl.contact_method,sp.full_name AS specialist_name
    FROM Consultation c JOIN Client cl ON cl.client_id=c.client_id
    JOIN Specialist sp ON sp.specialist_id=c.specialist_id WHERE c.consultation_id=?`,[id]);
  return row;
}
function buildReminders(c, futureOnly=true){
  if(!c||!isActive(c.status)||c.start_sql<=c.now_sql)return [];
  const channel=CHANNEL[c.contact_method];
  if(!channel)throw new Error("Невідомий спосіб зв'язку для нагадування");
  const place=c.meeting_place?"\nМісце: "+c.meeting_place:"";
  const message_text="Нагадуємо про консультацію "+c.start_label+" (психолог "+c.specialist_name+")"+place;
  return [{reminder_type:TYPES[0],scheduled_at:c.day_at},{reminder_type:TYPES[1],scheduled_at:c.hour_at}]
    .filter(r=>r.scheduled_at && (!futureOnly || r.scheduled_at>=c.now_sql))
    .map(r=>({...r,channel,message_text}));
}
function matches(row,expected){
  return expected&&row.scheduled_at===expected.scheduled_at&&row.channel===expected.channel&&row.message_text===expected.message_text;
}
async function invalidate(conn,row){
  const state=row.dispatch_state==="claimed"?"unknown":"cancelled";
  await conn.query("UPDATE Reminder SET dispatch_state=?,claim_token=NULL WHERE reminder_id=? AND dispatch_state IN ('ready','claimed')",[state,row.reminder_id]);
}

// Caller holds participant lock(s); booking mutations already hold
// Consultation. Owner-only edits may lock their consultations here.
// Never acquire another owner lock from this function.
async function syncRemindersForConsultation(conn,id,{force=false}={}){
  const locked=await conn.query("SELECT consultation_id FROM Consultation WHERE consultation_id=? FOR UPDATE",[id]);
  if(!locked.length)return [];
  const c=await context(conn,id);
  const desired=buildReminders(c,false);
  const rows=await conn.query(`SELECT reminder_id,reminder_type,channel,message_text,delivery_status,
    dispatch_state, DATE_FORMAT(scheduled_at,'%Y-%m-%d %H:%i:%s') AS scheduled_at
    FROM Reminder WHERE consultation_id=? ORDER BY reminder_id DESC FOR UPDATE`,[id]);
  // A known/uncertain terminal attempt for the same scheduled event
  // suppresses another attempt even after an exact-boundary edit/clock rollback.
  // Legacy sent tasks have no trustworthy scheduled_at; conservatively retain
  // that type on ordinary synchronization.
  const delivered=new Set(desired.filter(goal=>rows.some(row=>row.reminder_type===goal.reminder_type &&
    ((row.scheduled_at===goal.scheduled_at && (row.delivery_status==="Надіслано"||row.dispatch_state==="unknown"))
      || (!force&&row.scheduled_at==null&&row.delivery_status==="Надіслано")))).map(goal=>goal.reminder_type));
  const keep=new Set(delivered);
  for(const row of rows){
    if(row.dispatch_state==="cancelled"||row.dispatch_state==="unknown")continue;
    const goal=desired.find(d=>d.reminder_type===row.reminder_type);
    if(row.delivery_status==="Надіслано"){
      // Preserve historical outcome. On ordinary confirm/notes edits avoid
      // sending the same type again; legacy successfully sent is conservative.
      if(goal&&!force&&(matches(row,goal)||row.scheduled_at==null))keep.add(row.reminder_type);
      continue;
    }
    if(!force&&!keep.has(row.reminder_type)&&matches(row,goal)){
      keep.add(row.reminder_type);continue;
    }
    await invalidate(conn,row);
    // Invalidating a durable claim makes its outcome unknown. The same
    // scheduled event must not produce a new task even in this transaction.
    if(row.dispatch_state==="claimed"&&goal&&row.scheduled_at===goal.scheduled_at)keep.add(goal.reminder_type);
  }
  const created=[];
  for(const goal of desired){
    if(keep.has(goal.reminder_type)||goal.scheduled_at<c.now_sql)continue;
    await conn.query(`INSERT INTO Reminder
      (consultation_id,reminder_type,channel,sent_time,scheduled_at,delivery_status,message_text)
      VALUES (?,?,?,?,?,'Очікує',?)`,[id,goal.reminder_type,goal.channel,goal.scheduled_at,goal.scheduled_at,goal.message_text]);
    created.push(goal);
  }
  return created;
}
async function syncForOwner(conn,column,ownerId){
  // Owner lock is already held, then lock consultations in id order.
  const list=await conn.query("SELECT consultation_id FROM Consultation WHERE "+column+"=? AND status IN ('Запланована','Підтверджена') ORDER BY consultation_id",[ownerId]);
  for(const c of list)await syncRemindersForConsultation(conn,c.consultation_id,{force:true});
}
const syncRemindersForClient=(conn,id)=>syncForOwner(conn,"client_id",id);
const syncRemindersForSpecialist=(conn,id)=>syncForOwner(conn,"specialist_id",id);

async function lockTask(conn,id){
  const [candidate]=await conn.query("SELECT consultation_id FROM Reminder WHERE reminder_id=?",[id]);
  if(!candidate)return null;
  await lockExisting(conn,candidate.consultation_id); // Specialist→Client→Consultation
  const [task]=await conn.query(`SELECT r.*,DATE_FORMAT(r.scheduled_at,'%Y-%m-%d %H:%i:%s') AS scheduled_at
    FROM Reminder r WHERE reminder_id=? AND consultation_id=? FOR UPDATE`,[id,candidate.consultation_id]);
  if(!task)return null;
  const c=await context(conn,candidate.consultation_id);
  return {task,c};
}
function outcome(ok,status,message,statusCode=409){return {ok,status,message,statusCode};}
function current(task,c){
  const goal=buildReminders(c,false).find(d=>d.reminder_type===task.reminder_type);
  return matches(task,goal);
}

async function claimReminder(id,allowedStatuses){
  return transaction(async conn=>{
    const locked=await lockTask(conn,id);
    if(!locked)return outcome(false,null,"Нагадування не знайдено",404);
    const {task,c}=locked;
    if(task.dispatch_state!=="ready"||!allowedStatuses.includes(task.delivery_status))
      return outcome(false,stateLabel(task),"Нагадування вже оброблено або неактуальне");
    if(!current(task,c)){
      await invalidate(conn,task);
      return outcome(false,"Скасовано","Нагадування застаріло; відправлення не виконано");
    }
    if(task.scheduled_at>c.now_sql)return outcome(false,task.delivery_status,"Час нагадування ще не настав");
    const prior=await conn.query(`SELECT reminder_id FROM Reminder
      WHERE consultation_id=? AND reminder_type=? AND reminder_id<>?
        AND ((scheduled_at=? AND (delivery_status='Надіслано' OR dispatch_state='unknown'))
          OR (scheduled_at IS NULL AND delivery_status='Надіслано')) LIMIT 1`,
      [task.consultation_id,task.reminder_type,id,task.scheduled_at]);
    if(prior.length){
      await invalidate(conn,task);
      return outcome(false,"Скасовано","Результат цього нагадування вже існує або невідомий");
    }
    const token=randomUUID();
    await conn.query(`UPDATE Reminder SET dispatch_state='claimed',claim_token=?,attempt_count=attempt_count+1,attempt_started_at=NOW()
      WHERE reminder_id=?`,[token,id]);
    return {ok:true,token};
  });
}
async function finishClaim(id,token,send=senderStub.send){
  // IMPORTANT: never call the retrying transaction() wrapper here. Any
  // failure after sender invocation/uncertain commit leaves a durable claim.
  // This stub is local and bounded, so keeping the participant locks until
  // commit serializes contact/cancel/reschedule vs simulation.
  return runDBTransaction(async conn=>{
    const locked=await lockTask(conn,id);
    if(!locked)return outcome(false,null,"Нагадування не знайдено",404);
    const {task,c}=locked;
    if(task.dispatch_state!=="claimed"||task.claim_token!==token)
      return outcome(false,stateLabel(task),"Завдання змінилося; відправлення не виконано");
    if(!current(task,c)||task.scheduled_at>c.now_sql){
      await invalidate(conn,task);
      return outcome(false,"Невідомий результат","Нагадування більше не актуальне");
    }
    // Only the explicit pre-send validation failure is safe to retry.
    const validation=senderStub.validate({...task,phone:c.phone,email:c.email});
    if(validation){
      await conn.query("UPDATE Reminder SET dispatch_state='ready',claim_token=NULL,delivery_status='Помилка' WHERE reminder_id=?",[id]);
      return outcome(false,"Помилка",validation,422);
    }
    const result=await send({reminder_id:id,channel:task.channel}); // no destination/message logged
    if(result?.simulated!==true)throw new Error('Unconfirmed simulation result');
    await conn.query("UPDATE Reminder SET dispatch_state='ready',claim_token=NULL,delivery_status='Надіслано',simulated_at=NOW() WHERE reminder_id=?",[id]);
    return outcome(true,"Надіслано","Нагадування оброблено (імітація)",200);
  },{isolation:"READ COMMITTED"});
}
async function sendReminder(id,allowedStatuses){
  if(!Array.isArray(allowedStatuses)||!allowedStatuses.length||allowedStatuses.some(s=>!["Очікує","Помилка"].includes(s)))throw new Error("Invalid reminder status");
  const claim=await claimReminder(id,allowedStatuses);
  if(!claim.ok)return claim;
  try{return await finishClaim(id,claim.token);}
  catch(err){
    // No implicit retry, even for lock timeout. Recovery marks unknown.
    logError("REMINDER_UNCERTAIN",err);
    return outcome(false,"Обробляється","Результат спроби не підтверджено. Автоматичного повтору не буде.",503);
  }
}

async function recoverClaim(id){
  return transaction(async conn=>{
    const target=await lockTask(conn,id);
    if(!target||target.task.dispatch_state!=="claimed")return;
    // Do not resend at timeout: process may have crashed after side effect.
    await conn.query(`UPDATE Reminder SET dispatch_state='unknown',claim_token=NULL
      WHERE reminder_id=? AND dispatch_state='claimed' AND attempt_started_at<=DATE_SUB(NOW(),INTERVAL 5 MINUTE)`,[id]);
  });
}
async function reconcileConsultation(id){
  try{
    await transaction(async conn=>{
      await lockExisting(conn,id);
      await syncRemindersForConsultation(conn,id);
    });
  }catch(err){if(!(isBusinessError(err)&&[404,409].includes(err.statusCode)))throw err;}
}

module.exports={buildReminders,stateLabel,reminderContext:context,syncRemindersForConsultation,syncRemindersForClient,syncRemindersForSpecialist,
  claimReminder,finishClaim,sendReminder,recoverClaim,reconcileConsultation};
