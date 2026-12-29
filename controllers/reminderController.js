"use strict";
const {runDBCommand}=require("../db/connection");
const {sendReminder,stateLabel}=require("../services/reminderService");
const {isBusinessError}=require("../services/businessRules");
const {logError}=require("../utils/respond");
exports.getReminders=async(req,res,next)=>{
  try{
    const reminders=await runDBCommand(`SELECT r.reminder_id,r.reminder_type,r.channel,r.delivery_status,r.dispatch_state,r.message_text,r.attempt_count,
      DATE_FORMAT(c.consultation_date,'%Y-%m-%d %H:%i') AS consultation_date,
      DATE_FORMAT(c.consultation_date,'%Y-%m-%dT%H:%i') AS consultation_date_iso,
      DATE_FORMAT(r.sent_time,'%Y-%m-%d %H:%i') AS sent_time,
      DATE_FORMAT(r.sent_time,'%Y-%m-%dT%H:%i') AS sent_time_iso,
      DATE_FORMAT(r.scheduled_at,'%Y-%m-%d %H:%i') AS scheduled_at,
      DATE_FORMAT(r.attempt_started_at,'%Y-%m-%d %H:%i') AS attempt_started_at,
      DATE_FORMAT(r.simulated_at,'%Y-%m-%d %H:%i') AS simulated_at,
      (r.dispatch_state='ready' AND r.scheduled_at IS NOT NULL AND r.delivery_status='Помилка'
        AND r.scheduled_at<=NOW() AND c.consultation_date>NOW() AND c.status IN ('Запланована','Підтверджена')) AS can_retry,
      c.consultation_id,cl.client_id,cl.full_name AS client_name
      FROM Reminder r JOIN Consultation c ON c.consultation_id=r.consultation_id
      JOIN Client cl ON cl.client_id=c.client_id ORDER BY r.reminder_id DESC`);
    const summary={"Очікує":0,"Надіслано":0,"Помилка":0,"Обробляється":0,"Скасовано":0,"Невідомий результат":0,"Старе (неактуальне)":0};
    for(const r of reminders){r.display_status=stateLabel(r);summary[r.display_status]++;}
    res.render("reminders",{reminders,summary});
  }catch(err){next(err);}
};
exports.retryReminder=async(req,res)=>{
  const raw=req.params.id;const id=Number(raw);
  if(!/^\d+$/.test(raw)||!Number.isSafeInteger(id)||id<1||id>2147483647)return res.status(404).json({error:"Нагадування не знайдено"});
  try{
    const result=await sendReminder(id,["Помилка"]);
    if(!result.ok)return res.status(result.statusCode||409).json({error:result.message});
    return res.json({ok:true,message:result.message});
  }catch(err){
    if(isBusinessError(err))return res.status(err.statusCode).json({error:err.message});
    logError("REMINDER_RETRY",err);
    return res.status(500).json({error:"Не вдалося обробити нагадування"});
  }
};
