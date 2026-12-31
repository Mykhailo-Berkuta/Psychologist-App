"use strict";

const { runDBCommand } = require("../db/connection");
const { LEDGER_JOIN, AMOUNTS, ANOMALY } = require("../services/reportingService");
const consultationService = require("../services/consultationService");
const { CANCEL_REASON } = require("../services/paymentDeadlineService");
const {parseCalendar}=require("../services/calendarService");
const { STATUS, isActive, id, sqlDateTime, isBusinessError, conflictFromDatabase, fail } = require("../services/businessRules");
const { isFkRestrict } = require("../db/errors");
const { serverError } = require("../utils/respond");
const {wantsJson}=require("../utils/auth");

function wantsJsonError(req) {
  return wantsJson(req);
}
function businessError(error) {
  return isBusinessError(error) ? error : conflictFromDatabase(error);
}
function actionError(res, error, context, asJson = true) {
  const known = businessError(error);
  if (known) return asJson ? res.status(known.statusCode).json({ error: known.message, field: known.field || null }) :
    res.status(known.statusCode).render("error", { title: context, message: known.message });
  if (error.code === "ER_CHECK_CONSTRAINT_VIOLATED") {
    const message = "Дані порушують обмеження бази даних";
    return asJson ? res.status(400).json({ error: message }) : res.status(400).send(message);
  }
  return serverError(res, error, context, asJson);
}

// Список консультацій із клієнтами, психологами та послугами
exports.getConsultations = async (req, res, next) => {
  try {
    const conditions = {
      upcoming: "c.status IN ('Запланована','Підтверджена') AND DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE) > NOW()",
      overdue: "c.status IN ('Запланована','Підтверджена') AND DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE) <= NOW()",
      review: `(${ANOMALY})`,
      past: "c.status IN ('Проведена','Неявка')",
      cancelled: "c.status IN ('Скасована', 'Перенесена')",
    };
    const views = {
      upcoming: { condition: conditions.upcoming, orderBy: "c.consultation_date ASC" },
      overdue: { condition: conditions.overdue, orderBy: "c.consultation_date ASC" },
      review: {
        condition: conditions.review,
        orderBy: "c.consultation_date DESC",
      },
      past: { condition: conditions.past, orderBy: "c.consultation_date DESC" },
      cancelled: { condition: conditions.cancelled, orderBy: "c.consultation_date DESC" },
      all: { condition: null, orderBy: "c.consultation_date DESC" },
    };
    const requestedView = typeof req.query.view === "string" ? (req.query.view === "debt" ? "review" : req.query.view) : "";
    const view = Object.prototype.hasOwnProperty.call(views, requestedView) ? requestedView : "upcoming";
    const selectedView = views[view];

    const tabCountRows = await runDBCommand(`
      SELECT
        COALESCE(SUM(CASE WHEN ${conditions.upcoming} THEN 1 ELSE 0 END), 0) AS upcoming,
        COALESCE(SUM(CASE WHEN ${conditions.overdue} THEN 1 ELSE 0 END), 0) AS overdue,
        COALESCE(SUM(CASE WHEN ${conditions.review} THEN 1 ELSE 0 END), 0) AS review,
        COALESCE(SUM(CASE WHEN ${conditions.past} THEN 1 ELSE 0 END), 0) AS past,
        COALESCE(SUM(CASE WHEN ${conditions.cancelled} THEN 1 ELSE 0 END), 0) AS cancelled,
        COALESCE(SUM(CASE WHEN 1 = 1 THEN 1 ELSE 0 END), 0) AS all_count
      FROM Consultation c
      JOIN Client cl ON c.client_id = cl.client_id
      JOIN Specialist sp ON c.specialist_id = sp.specialist_id
      ${LEDGER_JOIN}
    `);
    const countRow = tabCountRows[0];
    const tabCounts = {
      upcoming: countRow.upcoming,
      overdue: countRow.overdue,
      review: countRow.review,
      past: countRow.past,
      cancelled: countRow.cancelled,
      all: countRow.all_count,
    };

    const consultations = await runDBCommand(`
      SELECT c.consultation_id,c.client_id, cl.full_name AS client_name, sp.full_name AS specialist_name,
             st.service_name, st.format, c.agreed_price, c.consultation_date,
             DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE) AS end_time,
             (c.consultation_date <= NOW()) AS has_started,
             (DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE) <= NOW()) AS has_ended,
             c.status,(c.status='Скасована' AND c.cancel_reason=?) AS cancelled_for_deadline,c.agreed_duration_min, (SELECT prev.consultation_id FROM Consultation prev WHERE prev.consultation_id=c.rescheduled_from_id AND prev.client_id=c.client_id) AS rescheduled_from_id,
             (SELECT child.consultation_id FROM Consultation child WHERE child.rescheduled_from_id=c.consultation_id AND child.client_id=c.client_id) AS rescheduled_to_id,
             (EXISTS(SELECT 1 FROM Payment p WHERE p.consultation_id=c.consultation_id OR p.origin_consultation_id=c.consultation_id)
               OR EXISTS(SELECT 1 FROM Consultation child WHERE child.rescheduled_from_id=c.consultation_id)
               OR EXISTS(SELECT 1 FROM Reminder r WHERE r.consultation_id=c.consultation_id AND (r.delivery_status<>'Очікує' OR r.dispatch_state IN ('claimed','unknown') OR r.attempt_count>0))
               OR c.rescheduled_from_id IS NOT NULL) AS has_history,
             ${AMOUNTS},
             topic_list.topic_names,
             (SELECT COUNT(*) FROM Reminder r WHERE r.consultation_id = c.consultation_id) AS reminder_count,
             (SELECT COUNT(*) FROM ConsultationTopic ct WHERE ct.consultation_id = c.consultation_id) AS topic_count
      FROM Consultation c
      JOIN Client cl ON c.client_id = cl.client_id
      JOIN Specialist sp ON c.specialist_id = sp.specialist_id
      LEFT JOIN ServiceType st ON c.service_id = st.service_id
      ${LEDGER_JOIN}
      LEFT JOIN (
        SELECT ct.consultation_id,
               GROUP_CONCAT(t.topic_name ORDER BY t.topic_name SEPARATOR ', ') AS topic_names
        FROM ConsultationTopic ct
        JOIN Topic t ON t.topic_id = ct.topic_id
        GROUP BY ct.consultation_id
      ) topic_list ON topic_list.consultation_id = c.consultation_id
      ${selectedView.condition ? `WHERE ${selectedView.condition}` : ""}
      ORDER BY ${selectedView.orderBy}
    `,[CANCEL_REASON]);
    res.render("consultations", { consultations, tabCounts, view });
  } catch (err) {
    return next(err);
  }
};

// Construct return URLs only from validated calendar primitives, never from a
// submitted arbitrary URL. Other workflows retain the consultations list.
function calendarReturn(source){
  if(!source||source.return_date===undefined||source.return_view===undefined)return null;
  const period=parseCalendar({date:source.return_date,view:source.return_view,specialist_id:source.return_specialist??""},source.return_date);
  if(period.error)return null;
  return {date:period.date,view:period.view,specialist:period.specialistId==null?"":String(period.specialistId),
    href:"/calendar?"+new URLSearchParams({date:period.date,view:period.view,specialist_id:period.specialistId==null?"":String(period.specialistId)}).toString()};
}
function scalar(value){return typeof value==="string"||typeof value==="number"?String(value):"";}
async function getAddConsultationFormData(req, formData = null) {
  const [clock]=await runDBCommand("SELECT DATE_FORMAT(DATE_ADD(NOW(),INTERVAL 1 MINUTE),'%Y-%m-%dT%H:%i') AS min_start");
  const clients=await runDBCommand("SELECT client_id,full_name FROM Client WHERE status='Активний' ORDER BY full_name");
  const specialists=await runDBCommand("SELECT specialist_id,full_name FROM Specialist WHERE status='Працює' ORDER BY full_name");
  const services=await runDBCommand("SELECT service_id,service_name,format,price,duration_min FROM ServiceType WHERE is_archived=0 ORDER BY service_name");
  const topics=await runDBCommand("SELECT topic_id,topic_name,category FROM Topic WHERE is_archived=0 ORDER BY category,topic_name");
  const source=formData||req.query||{};
  const values=formData?{...formData}:{};
  const warnings=[];
  const selectedClient=clients.find(c=>String(c.client_id)===scalar(source.client_id));
  const selectedSpecialist=specialists.find(s=>String(s.specialist_id)===scalar(source.specialist_id));
  if(source.client_id!=null&&source.client_id!==""&&!selectedClient)warnings.push("Обраний клієнт недоступний; оберіть іншого.");
  if(source.specialist_id!=null&&source.specialist_id!==""&&!selectedSpecialist)warnings.push("Обраний психолог недоступний; оберіть іншого.");
  if(formData&&source.service_id&&!services.some(s=>String(s.service_id)===scalar(source.service_id)))warnings.push("Обрана послуга недоступна; уточніть послугу.");
  values.specialist_id=selectedSpecialist?String(selectedSpecialist.specialist_id):"";
  if(!formData&&source.consultation_date!=null){
    try{
      const normalized=sqlDateTime(source.consultation_date).replace(" ","T");
      values.consultation_date=normalized.slice(0,16);
      if(values.consultation_date<clock.min_start)warnings.push("Обраний час вже минув. Вкажіть новий час.");
    }catch(error){if(!isBusinessError(error))throw error;warnings.push("Некоректний час із розкладу; вкажіть дату й час.");}
  }
  return {clients,specialists,services,topics,selectedClientId:selectedClient?.client_id??null,inactiveClientWarning:false,
    formData:values,warnings,minStart:clock.min_start,calendarContext:calendarReturn(source),error:null,errorField:null};
}

async function renderAddConsultationError(req, res, message, errorField = null, statusCode = 400) {
  const formData = await getAddConsultationFormData(req, req.body || {});
  return res.status(statusCode).render("add_consultation", {
    ...formData,
    error: message,
    errorField,
  });
}

// Форма додавання консультації
exports.showAddForm = async (req, res, next) => {
  try {
    const formData = await getAddConsultationFormData(req);
    res.render("add_consultation", formData);
  } catch (err) {
    return next(err);
  }
};

// Додавання: статус завжди Запланована, перевірки й запис — в одному сервісі.
exports.addConsultation = async (req, res, next) => {
  try {
    await consultationService.create(req.body);
    const target=calendarReturn(req.body);
    res.redirect(target?target.href:"/consultations");
  } catch (error) {
    const known = businessError(error);
    if (known) {
      if (wantsJsonError(req)) return res.status(known.statusCode).json({error:known.message,field:known.field||null});
      return renderAddConsultationError(req, res, known.message, known.field, known.statusCode);
    }
    if (error.code === "ER_CHECK_CONSTRAINT_VIOLATED") {const message="Дані порушують обмеження бази даних";return wantsJsonError(req)?res.status(400).json({error:message}):renderAddConsultationError(req,res,message); }
    return next(error);
  }
};

exports.showEditForm = async (req, res, next) => {
  try {
    const consultationId = id(req.params.id, "Консультація");
    const rows = await runDBCommand(
      "SELECT c.*, DATE_FORMAT(consultation_date, '%Y-%m-%dT%H:%i:%s') AS date_value, (consultation_date <= NOW()) AS has_started, " +
      "(EXISTS(SELECT 1 FROM Payment p WHERE p.consultation_id=c.consultation_id)) AS has_payments " +
      "FROM Consultation c WHERE consultation_id=?", [consultationId]);
    if (!rows.length) return res.status(404).send("Консультацію не знайдено");
    const consultation = rows[0];
    if (!isActive(consultation.status)) return res.status(409).render("error", {
      title: "Неможливо редагувати консультацію", message: "Закриті консультації зберігаються в історії.",
    });
    const clients = await runDBCommand("SELECT client_id, full_name FROM Client WHERE status='Активний' OR client_id=? ORDER BY full_name", [consultation.client_id]);
    const specialists = await runDBCommand("SELECT specialist_id, full_name FROM Specialist WHERE status='Працює' OR specialist_id=? ORDER BY full_name", [consultation.specialist_id]);
    const services = await runDBCommand("SELECT service_id, service_name, format, price, duration_min FROM ServiceType WHERE is_archived=0 OR service_id=? ORDER BY service_name", [consultation.service_id]);
    const topicRows = await runDBCommand("SELECT topic_id FROM ConsultationTopic WHERE consultation_id=?", [consultationId]);
    const topics = await runDBCommand("SELECT topic_id,topic_name,category,is_archived FROM Topic WHERE is_archived=0 OR EXISTS(SELECT 1 FROM ConsultationTopic ct WHERE ct.topic_id=Topic.topic_id AND ct.consultation_id=?) ORDER BY category,topic_name", [consultationId]);
    res.render("edit_consultation", {
      consultation, dateValue: consultation.date_value, clients, specialists, services, topics,
      selectedTopicIds: topicRows.map(row => Number(row.topic_id)),
      structureLocked: Boolean(consultation.has_started || consultation.has_payments || consultation.rescheduled_from_id != null || consultation.status === STATUS.CONFIRMED),
      priceLocked: Boolean(consultation.has_started),
    });
  } catch (error) {
    if (businessError(error)) return actionError(res, error, "Редагування консультації", false);
    return next(error);
  }
};

async function rescheduleRecord(rawId){
  const rows=await runDBCommand(
    "SELECT c.consultation_id,c.status,c.consultation_date,(c.consultation_date>NOW()) AS consultation_is_future,c.agreed_price,c.agreed_duration_min, "+
    "cl.full_name AS client_name,sp.full_name AS specialist_name,COALESCE(st.service_name,'Уточнюється') AS service_name,st.format "+
    "FROM Consultation c JOIN Client cl ON cl.client_id=c.client_id JOIN Specialist sp ON sp.specialist_id=c.specialist_id "+
    "LEFT JOIN ServiceType st ON st.service_id=c.service_id WHERE c.consultation_id=?",[id(rawId,"Консультація")]);
  if(!rows.length)fail(404,"Консультацію не знайдено");
  if(!isActive(rows[0].status)||!Number(rows[0].consultation_is_future))fail(409,"Перенести можна лише відкриту консультацію, що ще не почалася.");
  return rows[0];
}
exports.showRescheduleForm=async(req,res,next)=>{
  try{return res.render("reschedule_consultation",{consultation:await rescheduleRecord(req.params.id),returnDetail:req.query.return_detail==="1",formData:{},error:null,errorField:null});}
  catch(error){if(businessError(error))return actionError(res,error,"Перенесення консультації",false);return next(error);}
};
exports.rescheduleConsultation=async(req,res,next)=>{
  try{
    const newId=await consultationService.reschedule(req.params.id,req.body);
    return res.redirect(req.body?.return_detail==="1"?"/consultations/"+newId:"/consultations");
  }catch(error){
    const known=businessError(error);
    if(known&&known.field==="consultation_date")known.field="new_consultation_date";
    if(known&&!wantsJsonError(req)){
      try{return res.status(known.statusCode).render("reschedule_consultation",{consultation:await rescheduleRecord(req.params.id),returnDetail:req.body?.return_detail==="1",formData:req.body||{},error:known.message,errorField:known.field||null});}
      catch(renderError){if(businessError(renderError))return actionError(res,renderError,"Перенесення консультації",false);return next(renderError);}
    }
    return actionError(res,known||error,"Перенесення консультації",Boolean(wantsJsonError(req)));
  }
};
exports.updateConsultation = async (req,res) => {
  try {
    await consultationService.update(req.params.id, req.body);
    res.json({ redirect: req.body?.return_detail==="1"?"/consultations/"+id(req.params.id,"Консультація"):"/consultations" });
  } catch (error) { return actionError(res,error,"Оновлення консультації"); }
};
exports.confirmConsultation = async (req,res) => {
  try {
    await consultationService.confirm(req.params.id);
    res.json({ ok: true, message: "Консультацію підтверджено" });
  } catch (error) { return actionError(res,error,"Підтвердження консультації"); }
};
exports.completeConsultation = async (req,res) => {
  try {
    const result = await consultationService.complete(req.params.id);
    res.json({ ok: true, message: "Консультацію позначено проведеною", ...result });
  } catch (error) { return actionError(res,error,"Позначення консультації проведеною"); }
};
function closeResponse(res, result, message) {
  const paid = Number(result.pendingRefund);
  const suffix = result.invalidLegacyBalance ? ". Потрібна звірка історичних оплат" :
    paid > 0 ? ". До повернення: " + result.pendingRefund + " грн (повернення ще не оформлено)" : "";
  res.json({ ok: true, paid, pendingRefund: result.pendingRefund, message: message + suffix });
}
exports.cancelConsultation = async (req,res) => {
  try {
    closeResponse(res, await consultationService.cancel(req.params.id, req.body), "Консультацію скасовано");
  } catch (error) { return actionError(res,error,"Скасування консультації"); }
};
exports.markNoShow = async (req,res) => {
  try {
    closeResponse(res, await consultationService.noShow(req.params.id), "Позначено неявку");
  } catch (error) { return actionError(res,error,"Позначення неявки"); }
};
exports.deleteConsultation = async (req,res) => {
  try {
    await consultationService.remove(req.params.id);
    res.json({ redirect: "/consultations" });
  } catch (error) {
    if (isFkRestrict(error)) return res.status(409).json({error: "Неможливо видалити консультацію з історією. Використайте скасування."});
    return actionError(res,error,"Видалення консультації");
  }
};
