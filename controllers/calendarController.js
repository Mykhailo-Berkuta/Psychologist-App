"use strict";

const { snapshot, LEDGER_JOIN, AMOUNTS, END }=require("../services/reportingService");
const {parseCalendar,buildAgenda}=require("../services/calendarService");

exports.getCalendar=async(req,res,next)=>{
  try{
    const result=await snapshot(async query=>{
      const [clock]=await query("SELECT DATE_FORMAT(NOW(),'%Y-%m-%d %H:%i:%s') AS now_sql,DATE_FORMAT(CURDATE(),'%Y-%m-%d') AS today");
      const specialists=await query("SELECT specialist_id,full_name,status FROM Specialist ORDER BY (status='Працює') DESC,full_name,specialist_id");
      const period=parseCalendar(req.query,clock.today);
      if(period.error)return {error:period.error,specialists,today:clock.today};
      if(period.specialistId!=null&&!specialists.some(s=>Number(s.specialist_id)===period.specialistId))return {error:"Психолога не знайдено.",specialists,today:clock.today};
      const selected=specialists.filter(s=>period.specialistId==null||Number(s.specialist_id)===period.specialistId);
      const appointments=await query(`SELECT c.consultation_id,c.client_id,c.specialist_id,c.status,c.agreed_price,c.agreed_duration_min,c.agreed_duration_is_estimated,
        DATE_FORMAT(c.consultation_date,'%Y-%m-%d %H:%i:%s') AS start_sql,
        DATE_FORMAT(${END},'%Y-%m-%d %H:%i:%s') AS end_sql,
        (c.consultation_date<=NOW()) AS has_started,(${END}<=NOW()) AS has_ended,
        cl.full_name AS client_name,sp.full_name AS specialist_name,
        COALESCE(st.service_name,'Уточнюється') AS service_name,st.format,${AMOUNTS}
        FROM Consultation c JOIN Client cl ON cl.client_id=c.client_id
        JOIN Specialist sp ON sp.specialist_id=c.specialist_id
        LEFT JOIN ServiceType st ON st.service_id=c.service_id ${LEDGER_JOIN}
        WHERE c.consultation_date<? AND ${END}>?
        ${period.specialistId!=null?"AND c.specialist_id=?":""}
        ORDER BY c.consultation_date,c.specialist_id,c.consultation_id`,
        [period.end,period.start,...(period.specialistId!=null?[period.specialistId]:[])]);
      return {error:null,period,specialists,today:clock.today,agenda:buildAgenda(period,selected,appointments,clock.now_sql)};
    });
    res.set("Cache-Control","no-store");
    return res.status(result.error?400:200).render("calendar",result);
  }catch(err){next(err);}
};
