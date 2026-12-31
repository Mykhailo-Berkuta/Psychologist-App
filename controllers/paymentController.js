"use strict";

const { runDBCommand } = require("../db/connection");
const { STATUS, isActive, id, databaseCents, decimal, isBusinessError, DB_MONEY_MAX } = require("../services/businessRules");
const { recordPayment, paymentMaximum, newReceipt } = require("../services/paymentService");
const {wantsJson}=require("../utils/auth");

async function getConsultationOptions(mode) {
  const rows = await runDBCommand(
    "SELECT c.consultation_id,c.consultation_date,c.agreed_price,c.status,(c.consultation_date>NOW()) AS is_future,(c.consultation_date<=NOW()) AS has_started,cl.full_name AS client_name,COALESCE(p.net_paid,0.00) AS net_paid " +
    "FROM Consultation c JOIN Client cl ON cl.client_id=c.client_id LEFT JOIN " +
    "(SELECT consultation_id,SUM(CASE WHEN payment_type='Повернення' THEN -amount ELSE amount END) AS net_paid FROM Payment GROUP BY consultation_id) p " +
    "ON p.consultation_id=c.consultation_id ORDER BY c.consultation_date DESC");
  return rows.flatMap(row => {
    const max = paymentMaximum(row, databaseCents(row.net_paid), mode);
    if (max <= 0n) return [];
    return [{ ...row, max_amount: decimal(max > DB_MONEY_MAX ? DB_MONEY_MAX : max),
      default_type: mode === "refund" ? "Повернення" : isActive(row.status) && Number(row.is_future) ? "Передоплата" : "Оплата" }];
  });
}

exports.getPayments = async (req, res, next) => {
  try {
    const payments = await runDBCommand(
      "SELECT p.payment_id,p.receipt_number,cl.client_id,cl.full_name AS client_name,c.consultation_date,DATE_FORMAT(p.payment_date, '%Y-%m-%d') AS payment_date,p.amount,p.payment_method,p.payment_type," +
      "p.consultation_id,p.origin_consultation_id,origin.consultation_id AS origin_id,DATE_FORMAT(origin.consultation_date,'%Y-%m-%d %H:%i') AS origin_date," +
      "(p.origin_consultation_id IS NOT NULL AND origin.consultation_id IS NULL) AS origin_scope_mismatch " +
      "FROM Payment p JOIN Consultation c ON c.consultation_id=p.consultation_id " +
      "LEFT JOIN Consultation origin ON origin.consultation_id=p.origin_consultation_id AND origin.client_id=c.client_id " +
      "JOIN Client cl ON cl.client_id=c.client_id ORDER BY p.payment_date DESC,p.payment_id DESC");
    res.render("payments", { payments });
  } catch (error) { next(error); }
};

exports.showAddForm = async (req,res,next) => {
  try {
    if(req.query.mode!==undefined&&!["refund","payment"].includes(req.query.mode))return res.status(400).render("error",{title:"Некоректний режим",message:"Оберіть оплату або повернення."});
    const mode = req.query.mode === "refund" ? "refund" : "payment";
    const requested = req.query.consultation_id == null ? null : id(req.query.consultation_id,"Консультація");
    const consultations = await getConsultationOptions(mode);
    const selected = requested == null ? null : consultations.find(row => Number(row.consultation_id) === requested);
    if(requested!=null&&!selected){
      const rows=await runDBCommand("SELECT consultation_id FROM Consultation WHERE consultation_id=?",[requested]);
      return res.status(rows.length?409:404).render("error",{title:"Операція недоступна",message:rows.length?(mode==="refund"?"Для цієї консультації немає доступної суми повернення.":"Ця консультація не потребує або не приймає оплату."):"Консультацію не знайдено."});
    }
    const date = (await runDBCommand("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today"))[0].today;
    res.render("add_payment", {
      consultations, mode, paymentDate: date,maxPaymentDate:date,receiptNumber: newReceipt(date),
      paymentMethod:"Готівка",error:null,errorField:null,maxAmount:selected?.max_amount??"",
      selectedConsultationId: selected ? selected.consultation_id : null,
      amount: selected ? selected.max_amount : "", paymentType: selected ? selected.default_type : "Оплата",
      returnDetail:req.query.return_detail==="1"&&requested!=null,
    });
  } catch (error) {
    if (isBusinessError(error)) return res.status(error.statusCode).render("error", {title:"Оплати",message:error.message});
    return next(error);
  }
};

// For native forms keep the original receipt, amount and date on rejection.
// Never synthesize a replacement receipt or silently select another record.
async function paymentFormError(req,res,status,error,next){
  if(wantsJson(req))return res.status(status).json({error:error.message,field:error.field||null});
  try{
    const body=req.body||{},scalar=v=>typeof v==="string"||typeof v==="number"?String(v):"";
    const mode=body.payment_type==="Повернення"?"refund":"payment";
    const consultations=await getConsultationOptions(mode);
    const selected=consultations.find(c=>String(c.consultation_id)===scalar(body.consultation_id));
    const [clock]=await runDBCommand("SELECT DATE_FORMAT(CURDATE(),'%Y-%m-%d') AS today");
    return res.status(status).render("add_payment",{consultations,mode,selectedConsultationId:selected?.consultation_id??null,
      paymentDate:scalar(body.payment_date),maxPaymentDate:clock.today,receiptNumber:scalar(body.receipt_number),
      amount:scalar(body.amount),maxAmount:selected?.max_amount??"",paymentType:scalar(body.payment_type),paymentMethod:scalar(body.payment_method),
      returnDetail:body.return_detail==="1"&&Boolean(selected),error:error.message,errorField:error.field||null});
  }catch(renderError){return next(renderError);}
}
exports.addPayment=async(req,res,next)=>{
  try{
    const result=await recordPayment(req.body);
    const redirect=req.body?.return_detail==="1"?"/consultations/"+id(req.body.consultation_id,"Консультація"):"/payments";
    if(req.is("application/json"))return res.status(result.alreadyRecorded?200:201).json({ok:true,...result,redirect});
    return res.redirect(redirect);
  }catch(error){
    if(isBusinessError(error))return paymentFormError(req,res,error.statusCode,error,next);
    if(error.code==="ER_CHECK_CONSTRAINT_VIOLATED")return paymentFormError(req,res,400,{message:"Дані порушують обмеження бази даних"},next);
    return next(error);
  }
};

// Posted financial operations are immutable. Corrections are a new refund
// (when allowed), not an UPDATE/DELETE that rewrites the ledger.
const immutableMessage = "Записану оплату не можна змінювати або видаляти. Оформіть окреме дозволене повернення.";
async function immutable(req,res,next,plain){
  try{
    const rows=await runDBCommand("SELECT payment_id FROM Payment WHERE payment_id=?",[id(req.params.id,"Оплата")]);
    const status=rows.length?409:404,message=rows.length?immutableMessage:"Оплату не знайдено";
    return plain?res.status(status).render("error",{title:"Фінансова історія",message}):res.status(status).json({error:message});
  }catch(err){
    if(isBusinessError(err))return plain?res.status(err.statusCode).render("error",{title:"Фінансова історія",message:err.message}):res.status(err.statusCode).json({error:err.message});
    return next(err);
  }
}
exports.showEditForm=(req,res,next)=>immutable(req,res,next,true);
exports.updatePayment=(req,res,next)=>immutable(req,res,next,false);
exports.deletePayment=(req,res,next)=>immutable(req,res,next,false);
