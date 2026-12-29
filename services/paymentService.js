"use strict";

const { randomBytes } = require("node:crypto");
const { STATUS, isActive, isBusinessError, fail, id, cents, databaseCents, decimal, requiredText, sqlDate, transaction, dbClock } = require("./businessRules");
const { lockConsultation } = require("./bookingService");

const PAYMENT_TYPES = ["Передоплата", "Оплата", "Повернення"];
const METHODS = ["Готівка", "Картка", "Переказ"];

async function ledger(conn, consultationId) {
  // Caller must hold Consultation row FOR UPDATE. All ledger writers use
  // that same lock, including transfer on reschedule.
  const row = (await conn.query(
    "SELECT COUNT(*) AS payment_count, COALESCE(SUM(CASE WHEN payment_type = 'Повернення' THEN -amount ELSE amount END),0.00) AS net_paid " +
    "FROM Payment WHERE consultation_id = ?", [consultationId]))[0];
  return { count: Number(row.payment_count), net: databaseCents(row.net_paid) };
}

function paymentMaximum(consultation, net, mode) {
  const price = databaseCents(consultation.agreed_price);
  if (net < 0n) return 0n;
  if (mode === "refund") {
    // A normal completed consultation must remain fully paid. Only a
    // historical overpayment may be refunded without breaking that invariant.
    if (consultation.status === STATUS.COMPLETED) return net > price ? net - price : 0n;
    if (isActive(consultation.status) || [STATUS.CANCELLED, STATUS.RESCHEDULED, STATUS.NO_SHOW].includes(consultation.status)) return net;
    return 0n;
  }
  // Existing legacy completed debts may be settled; no new payment on a
  // cancelled/no-show/rescheduled record (the successor receives payments).
  return (isActive(consultation.status) || consultation.status === STATUS.COMPLETED) && price > net ? price - net : 0n;
}

function withField(field,fn){try{return fn();}catch(error){if(isBusinessError(error)&&!error.field)error.field=field;throw error;}}
function readPaymentInput(body = {}) {
  body = body || {};
  const consultationId = withField("consultation_id",()=>id(body.consultation_id, "Консультація"));
  const amount = withField("amount",()=>cents(body.amount, { min: 1n, label: "Сума" }));
  const date = withField("payment_date",()=>sqlDate(body.payment_date));
  if (!PAYMENT_TYPES.includes(body.payment_type)) fail(400, "Оберіть коректний тип оплати","payment_type");
  if (!METHODS.includes(body.payment_method)) fail(400, "Оберіть коректний спосіб оплати","payment_method");
  return { consultationId, amount, date, method: body.payment_method, type: body.payment_type,
    receipt: withField("receipt_number",()=>requiredText(body.receipt_number, "Номер квитанції", 30)) };
}
function newReceipt(today) { return "RCPT-" + today.slice(0, 4) + "-" + randomBytes(9).toString("hex").toUpperCase(); }

function sameReceipt(existing, input) {
  return existing.receipt_number === input.receipt &&
    (Number(existing.consultation_id) === input.consultationId || Number(existing.origin_consultation_id) === input.consultationId) &&
    existing.payment_date === input.date && databaseCents(existing.amount) === input.amount &&
    existing.payment_method === input.method && existing.payment_type === input.type;
}

async function recordPayment(body) {
  const input = readPaymentInput(body);
  try {
    return await transaction(async conn => {
      // Financial-only operation needs only the target Consultation lock;
      // never acquire participant locks after this lock.
      const consultation = await lockConsultation(conn, input.consultationId);
      const receipts = await conn.query(
        "SELECT payment_id, consultation_id, origin_consultation_id, receipt_number, DATE_FORMAT(payment_date, '%Y-%m-%d') AS payment_date, amount, payment_method, payment_type FROM Payment WHERE receipt_number = ?", [input.receipt]);
      if (receipts.length) {
        if (sameReceipt(receipts[0], input)) return { paymentId: receipts[0].payment_id, alreadyRecorded: true };
        fail(409, "Номер квитанції вже використано для іншої операції","receipt_number");
      }
      const clock = await dbClock(conn);
      if (input.date > clock.today) fail(400, "Дата оплати не може бути в майбутньому","payment_date");
      const { net } = await ledger(conn, input.consultationId);
      if (net < 0n) fail(409, "Історична сума оплат некоректна, потрібна звірка");
      const mode = input.type === "Повернення" ? "refund" : "payment";
      if (input.type === "Передоплата" && (!isActive(consultation.status) || consultation.start_sql <= clock.now_sql)) {
        fail(409, "Передоплата можлива лише до початку відкритої консультації","payment_type");
      }
      const max = paymentMaximum(consultation, net, mode);
      if (max <= 0n) fail(409, mode === "refund" ? "Немає суми, доступної до повернення" : "Оплата для цієї консультації недоступна або її вже сплачено");
      if (input.amount > max) fail(409, (mode === "refund" ? "Перевищено доступну суму повернення: " : "Перевищено залишок до сплати: ") + decimal(max) + " грн","amount");

      const result = await conn.query(
        "INSERT INTO Payment (consultation_id, origin_consultation_id, payment_date, amount, payment_method, payment_type, receipt_number) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [input.consultationId, input.consultationId, input.date, decimal(input.amount), input.method, input.type, input.receipt]);
      return { paymentId: result.insertId, alreadyRecorded: false };
    });
  } catch (error) {
    // A receipt racing on a different consultation is serialized by UNIQUE.
    // Its transaction rolls back; no second payment is inserted.
    if (error.code === "ER_DUP_ENTRY") fail(409, "Номер квитанції вже використано. Перевірте журнал оплат.","receipt_number");
    throw error;
  }
}

module.exports = { ledger, paymentMaximum, recordPayment, newReceipt };
