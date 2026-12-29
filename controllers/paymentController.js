"use strict";

const { runDBCommand } = require("../db/connection");
const { STATUS, isActive, id, databaseCents, decimal, isBusinessError, DB_MONEY_MAX } = require("../services/businessRules");
const { recordPayment, paymentMaximum, newReceipt } = require("../services/paymentService");

async function getConsultationOptions(mode) {
  const rows = await runDBCommand(
    "SELECT c.consultation_id,c.consultation_date,c.agreed_price,c.status,(c.consultation_date>NOW()) AS is_future,cl.full_name AS client_name,COALESCE(p.net_paid,0.00) AS net_paid " +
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
      "SELECT p.payment_id,p.receipt_number,cl.full_name AS client_name,c.consultation_date,DATE_FORMAT(p.payment_date, '%Y-%m-%d') AS payment_date,p.amount,p.payment_method,p.payment_type," +
      "p.consultation_id,p.origin_consultation_id FROM Payment p JOIN Consultation c ON c.consultation_id=p.consultation_id " +
      "JOIN Client cl ON cl.client_id=c.client_id ORDER BY p.payment_date DESC,p.payment_id DESC");
    res.render("payments", { payments });
  } catch (error) { next(error); }
};

exports.showAddForm = async (req,res,next) => {
  try {
    const mode = req.query.mode === "refund" ? "refund" : "payment";
    const requested = req.query.consultation_id == null ? null : id(req.query.consultation_id,"Консультація");
    const consultations = await getConsultationOptions(mode);
    const selected = requested == null ? consultations[0] : consultations.find(row => Number(row.consultation_id) === requested);
    if (requested != null && !selected) return res.status(409).render("error", {
      title: "Операція недоступна", message: mode === "refund" ? "Для цієї консультації немає доступної суми повернення." : "Ця консультація не потребує або не приймає оплату.",
    });
    const date = (await runDBCommand("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today"))[0].today;
    res.render("add_payment", {
      consultations, mode, paymentDate: date, receiptNumber: newReceipt(date),
      selectedConsultationId: selected ? selected.consultation_id : null,
      amount: selected ? selected.max_amount : "", paymentType: selected ? selected.default_type : "Оплата",
      returnDetail:req.query.return_detail==="1"&&requested!=null,
    });
  } catch (error) {
    if (isBusinessError(error)) return res.status(error.statusCode).render("error", {title:"Оплати",message:error.message});
    return next(error);
  }
};

exports.addPayment = async (req,res,next) => {
  try {
    const result = await recordPayment(req.body);
    const redirect=req.body?.return_detail==="1"?"/consultations/"+id(req.body.consultation_id,"Консультація"):"/payments";
    if (req.is("application/json")) return res.status(result.alreadyRecorded ? 200 : 201).json({ ok:true, ...result, redirect });
    return res.redirect(redirect);
  } catch (error) {
    if (isBusinessError(error)) {
      if (req.is("application/json") || req.get("X-Requested-With") === "fetch") return res.status(error.statusCode).json({error:error.message,field:error.field||null});
      return res.status(error.statusCode).render("error",{title:"Не вдалося записати операцію",message:error.message});
    }
    if (error.code === "ER_CHECK_CONSTRAINT_VIOLATED") return res.status(400).send("Дані порушують обмеження бази даних");
    return next(error);
  }
};

// Posted financial operations are immutable. Corrections are a new refund
// (when allowed), not an UPDATE/DELETE that rewrites the ledger.
const immutableMessage = "Записану оплату не можна змінювати або видаляти. Оформіть окреме дозволене повернення.";
exports.showEditForm = (req,res) => res.status(409).render("error",{title:"Фінансова історія",message:immutableMessage});
exports.updatePayment = (req,res) => res.status(409).json({error:immutableMessage});
exports.deletePayment = (req,res) => res.status(409).json({error:immutableMessage});
