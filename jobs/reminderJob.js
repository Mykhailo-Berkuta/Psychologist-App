"use strict";
const cron=require("node-cron");
const {runDBCommand}=require("../db/connection");
const {logError}=require("../utils/respond");
const {sendReminder,recoverClaim,reconcileConsultation}=require("../services/reminderService");
let isRunning=false;
async function checkReminders(){
  if(isRunning)return;isRunning=true;
  const safe=async(fn,id)=>{try{await fn(id);}catch(err){logError("REMINDER_JOB",err);}};
  try{
    const claimed=await runDBCommand("SELECT reminder_id FROM Reminder WHERE dispatch_state='claimed' AND attempt_started_at<=DATE_SUB(NOW(),INTERVAL 5 MINUTE) ORDER BY attempt_started_at LIMIT 50");
    for(const r of claimed)await safe(recoverClaim,r.reminder_id);
    // Migrate legacy pending/failed tasks by current consultation data;
    // expire any task for a started/closed consultation, retaining rows.
    const stale=await runDBCommand(`SELECT DISTINCT r.consultation_id FROM Reminder r JOIN Consultation c ON c.consultation_id=r.consultation_id
      WHERE r.dispatch_state IN ('ready','claimed') AND r.delivery_status IN ('Очікує','Помилка')
      AND (r.scheduled_at IS NULL OR c.status NOT IN ('Запланована','Підтверджена') OR c.consultation_date<=NOW())
      ORDER BY r.consultation_id LIMIT 50`);
    for(const r of stale)await safe(reconcileConsultation,r.consultation_id);
    const due=await runDBCommand(`SELECT r.reminder_id FROM Reminder r JOIN Consultation c ON c.consultation_id=r.consultation_id
      WHERE r.dispatch_state='ready' AND r.delivery_status='Очікує' AND r.scheduled_at<=NOW()
      AND c.status IN ('Запланована','Підтверджена') AND c.consultation_date>NOW()
      ORDER BY r.scheduled_at,r.reminder_id LIMIT 50`);
    for(const r of due)await safe(id=>sendReminder(id,["Очікує"]),r.reminder_id);
  }catch(err){logError("REMINDER_JOB",err);}
  finally{isRunning=false;}
}
function startReminderJob(){const task=cron.schedule("* * * * *",checkReminders);void checkReminders();return task;}
module.exports={startReminderJob,checkReminders};
