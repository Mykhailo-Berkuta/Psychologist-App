"use strict";

const { randomBytes } = require("node:crypto");
const { STATUS, isActive, isBusinessError, BusinessError, fail, id, cents, databaseCents, decimal, requiredText, sqlDate, transaction } = require("./businessRules");
const { lockExisting } = require("./bookingService");
const { ledger, reconcileLocked, cancelledForDeadline, DEADLINE_MESSAGE } = require("./paymentDeadlineService");

const PAYMENT_TYPES = ["Передоплата", "Оплата", "Повернення"];
const METHODS = ["Готівка", "Картка", "Переказ"];

function paymentMaximum(consultation, net, mode) {
  const price = databaseCents(consultation.agreed_price);
  if (net < 0n) return 0n;
  const started = Boolean(Number(consultation.has_started));
  if (mode === "refund") {
    // A started active or completed consultation must remain fully paid.
    // Only the surplus may be refunded without breaking that invariant.
    if (consultation.status === STATUS.COMPLETED || (isActive(consultation.status) && started)) return net > price ? net - price : 0n;
    if (isActive(consultation.status) || [STATUS.CANCELLED, STATUS.RESCHEDULED, STATUS.NO_SHOW].includes(consultation.status)) return net;
    return 0n;
  }
  // Existing legacy completed debts may be settled; no new payment on a
  // cancelled/no-show/rescheduled record (the successor receives payments).
  return ((isActive(consultation.status) && !started) || consultation.status === STATUS.COMPLETED) && price > net ? price - net : 0n;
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
    const outcome = await transaction(async conn => {
      // Deadline reconciliation can cancel and invalidate reminders, so use
      // the same participant -> consultation lock order as lifecycle actions.
      const { consultation: before } = await lockExisting(conn, input.consultationId);
      const receipts = await conn.query(
        "SELECT payment_id, consultation_id, origin_consultation_id, receipt_number, DATE_FORMAT(payment_date, '%Y-%m-%d') AS payment_date, amount, payment_method, payment_type FROM Payment WHERE receipt_number = ?", [input.receipt]);
      const { consultation, financial: { net }, clock, expired } = await reconcileLocked(conn, before);
      const mode = input.type === "Повернення" ? "refund" : "payment";
      try {
        // Exact repeats are idempotent even after the deadline or transfer.
        if (receipts.length) {
          if (sameReceipt(receipts[0], input)) return { paymentId: receipts[0].payment_id, alreadyRecorded: true };
          fail(409, "Номер квитанції вже використано для іншої операції","receipt_number");
        }
        if (mode === "payment" && cancelledForDeadline(consultation)) fail(409, DEADLINE_MESSAGE);
        if (input.date > clock.today) fail(400, "Дата оплати не може бути в майбутньому","payment_date");
        if (net < 0n) fail(409, "Історична сума оплат некоректна, потрібна звірка");
        const started = consultation.start_sql <= clock.now_sql;
        if (input.type === "Передоплата" && (!isActive(consultation.status) || started)) {
          fail(409, "Передоплата можлива лише до початку відкритої консультації","payment_type");
        }
        if (mode === "payment" && isActive(consultation.status) && started) {
          fail(409, "Оплату відкритої консультації потрібно зареєструвати до її початку","payment_type");
        }
        const max = paymentMaximum({...consultation, has_started: started}, net, mode);
        if (max <= 0n) fail(409, mode === "refund" ? "Немає суми, доступної до повернення. Для розпочатої сплаченої консультації спочатку скасуйте запис або позначте неявку." : "Оплата для цієї консультації недоступна або її вже сплачено");
        if (input.amount > max) fail(409, (mode === "refund" ? "Перевищено доступну суму повернення: " : "Перевищено залишок до сплати: ") + decimal(max) + " грн","amount");
      } catch (error) {
        // Validation above has no payment-side effects. If reconciliation
        // changed the status, commit it even when the submitted action fails.
        if (expired && isBusinessError(error)) return { rejectedAfterCancellation: error };
        throw error;
      }

      try {
        const result = await conn.query(
          "INSERT INTO Payment (consultation_id, origin_consultation_id, payment_date, amount, payment_method, payment_type, receipt_number) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [input.consultationId, input.consultationId, input.date, decimal(input.amount), input.method, input.type, input.receipt]);
        return { paymentId: result.insertId, alreadyRecorded: false };
      } catch (error) {
        // InnoDB duplicate-key rejection rolls back only this INSERT. An
        // expired appointment remains cancelled even if a concurrent refund
        // on a different consultation takes this receipt number first.
        if (expired && error.code === "ER_DUP_ENTRY") return {rejectedAfterCancellation:new BusinessError(409,
          "Номер квитанції вже використано. Перевірте журнал оплат.","receipt_number")};
        throw error;
      }
    });
    if (outcome.rejectedAfterCancellation) throw outcome.rejectedAfterCancellation;
    return outcome;
  } catch (error) {
    // A receipt racing on a different consultation is serialized by UNIQUE.
    // Its transaction rolls back; no second payment is inserted.
    if (error.code === "ER_DUP_ENTRY") fail(409, "Номер квитанції вже використано. Перевірте журнал оплат.","receipt_number");
    throw error;
  }
}

module.exports = { ledger, paymentMaximum, recordPayment, newReceipt };
