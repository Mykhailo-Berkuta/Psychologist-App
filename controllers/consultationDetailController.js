"use strict";
const {snapshot,LEDGER_JOIN,AMOUNTS,END}=require("../services/reportingService");
const {paymentHistory}=require("../services/consultationReadService");
const {id,isBusinessError}=require("../services/businessRules");
exports.getDetail=async(req,res,next)=>{
  try{
    const consultationId=id(req.params.id,"Консультація");
    const result=await snapshot(async query=>{
      const [c]=await query(`SELECT c.consultation_id,c.client_id,c.specialist_id,c.status,c.agreed_price,c.agreed_duration_min,
        c.agreed_duration_is_estimated,c.consultation_date,c.meeting_place,c.notes,c.cancel_reason,c.reschedule_reason,
        ${END} AS end_time,(c.consultation_date<=NOW()) AS has_started,(${END}<=NOW()) AS has_ended,
        cl.full_name AS client_name,sp.full_name AS specialist_name,st.service_name,st.format,
        previous.consultation_id AS rescheduled_from_id,following.consultation_id AS rescheduled_to_id,
        DATE_FORMAT(previous.consultation_date,'%Y-%m-%d %H:%i') AS previous_date,
        DATE_FORMAT(following.consultation_date,'%Y-%m-%d %H:%i') AS following_date,
        (c.rescheduled_from_id IS NOT NULL AND previous.consultation_id IS NULL) AS previous_mismatch,
        (EXISTS(SELECT 1 FROM Payment p WHERE p.consultation_id=c.consultation_id OR p.origin_consultation_id=c.consultation_id)
          OR EXISTS(SELECT 1 FROM Consultation child WHERE child.rescheduled_from_id=c.consultation_id)
          OR EXISTS(SELECT 1 FROM Reminder r WHERE r.consultation_id=c.consultation_id AND (r.delivery_status<>'Очікує' OR r.dispatch_state IN ('claimed','unknown') OR r.attempt_count>0))
          OR c.rescheduled_from_id IS NOT NULL) AS has_history,${AMOUNTS}
        FROM Consultation c JOIN Client cl ON cl.client_id=c.client_id JOIN Specialist sp ON sp.specialist_id=c.specialist_id
        LEFT JOIN ServiceType st ON st.service_id=c.service_id
        LEFT JOIN Consultation previous ON previous.consultation_id=c.rescheduled_from_id AND previous.client_id=c.client_id
        LEFT JOIN Consultation following ON following.rescheduled_from_id=c.consultation_id AND following.client_id=c.client_id
        ${LEDGER_JOIN} WHERE c.consultation_id=?`,[consultationId]);
      if(!c)return null;
      const topics=await query("SELECT t.topic_name,t.category FROM ConsultationTopic ct JOIN Topic t ON t.topic_id=ct.topic_id WHERE ct.consultation_id=? ORDER BY t.topic_name",[consultationId]);
      const payments=await paymentHistory(query,c.client_id,c.consultation_id);
      const moved=await query(`SELECT p.receipt_number,p.consultation_id,DATE_FORMAT(dest.consultation_date,'%Y-%m-%d %H:%i') AS consultation_date
        FROM Payment p JOIN Consultation dest ON dest.consultation_id=p.consultation_id
        WHERE p.origin_consultation_id=? AND p.consultation_id<>? AND dest.client_id=? ORDER BY p.payment_date,p.payment_id`,[consultationId,consultationId,c.client_id]);
      return {c,topics,payments,moved};
    });
    if(!result)return res.status(404).render("error",{title:"Консультацію не знайдено",message:"Цього запису немає."});
    res.set("Cache-Control","no-store");
    return res.render("consultation_detail",result);
  }catch(err){
    if(isBusinessError(err))return res.status(err.statusCode).render("error",{title:"Некоректний запис",message:err.message});
    return next(err);
  }
};
