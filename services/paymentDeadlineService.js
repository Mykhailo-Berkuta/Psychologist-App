"use strict";

const { runDBCommand } = require("../db/connection");
const { STATUS, ACTIVE_SQL, deadlineDue, databaseCents, transaction, dbClock, isBusinessError } = require("./businessRules");
const { lockExisting } = require("./bookingService");
const { syncRemindersForConsultation } = require("./reminderService");

const CANCEL_REASON = "Не оплачено вчасно";
const DEADLINE_MESSAGE = "Консультацію автоматично скасовано: не оплачено вчасно. За наявності передоплати оформіть фактичне повернення.";
const BATCH_SIZE = 100;

async function ledger(conn, consultationId) {
  // All ledger/lifecycle writers hold the consultation row FOR UPDATE.
  const row = (await conn.query(
    "SELECT COUNT(*) AS payment_count, COALESCE(SUM(CASE WHEN payment_type = 'Повернення' THEN -amount ELSE amount END),0.00) AS net_paid " +
    "FROM Payment WHERE consultation_id = ?", [consultationId]))[0];
  return { count: Number(row.payment_count), net: databaseCents(row.net_paid) };
}

function cancelledForDeadline(c) {
  return c.status === STATUS.CANCELLED && c.cancel_reason === CANCEL_REASON;
}

// Caller holds participant locks, then the consultation row lock.
// Read the authoritative clock AFTER acquiring the locks and reading ledger.
// No financial operation is fabricated: the existing net becomes refundable.
// Historical overpayments and negative balances require manual reconciliation.
async function reconcileLocked(conn, consultation) {
  const financial = await ledger(conn, consultation.consultation_id);
  const clock = await dbClock(conn);
  if (!deadlineDue(consultation, financial.net, clock.now_sql)) {
    return { consultation, financial, clock, expired: false };
  }
  await conn.query("UPDATE Consultation SET status=?,cancel_reason=? WHERE consultation_id=?",
    [STATUS.CANCELLED, CANCEL_REASON, consultation.consultation_id]);
  await syncRemindersForConsultation(conn, consultation.consultation_id);
  return { consultation: {...consultation, status: STATUS.CANCELLED, cancel_reason: CANCEL_REASON}, financial, clock, expired: true };
}

async function reconcileOne(consultationId) {
  try {
    return await transaction(async conn => {
      const { consultation } = await lockExisting(conn, consultationId);
      return (await reconcileLocked(conn, consultation)).expired;
    });
  } catch (error) {
    // A draft deleted after the candidate query no longer needs reconciliation.
    if (isBusinessError(error) && error.statusCode === 404) return false;
    throw error;
  }
}

// Candidate selection is not a decision. Every candidate is rechecked under
// locks with a fresh clock; processed rows leave the candidate set.
async function sweepBatch() {
  let closed = 0;
  const candidates = await runDBCommand(`SELECT c.consultation_id FROM Consultation c
    LEFT JOIN Payment p ON p.consultation_id=c.consultation_id
    WHERE c.status IN ${ACTIVE_SQL} AND c.agreed_price>0 AND c.consultation_date<=NOW()
    GROUP BY c.consultation_id,c.agreed_price
    HAVING COALESCE(SUM(CASE WHEN p.payment_type='Повернення' THEN -p.amount ELSE p.amount END),0)>=0
       AND COALESCE(SUM(CASE WHEN p.payment_type='Повернення' THEN -p.amount ELSE p.amount END),0)<c.agreed_price
    ORDER BY c.consultation_id LIMIT ?`,[BATCH_SIZE+1]);
  for (const candidate of candidates.slice(0,BATCH_SIZE)) {
    if (await reconcileOne(Number(candidate.consultation_id))) closed++;
  }
  return { closed, more: candidates.length > BATCH_SIZE };
}

// Coalesce a single batch, not a whole backlog. HTTP requests never wait for
// all the batches of a running background sweep. Failed runs are not cached.
let inFlight = null;
async function sharedBatch() {
  if (inFlight) return inFlight;
  inFlight = sweepBatch();
  try { return await inFlight; }
  finally { inFlight = null; }
}
async function reconcilePaymentDeadlines({drain = false} = {}) {
  let closed=0;
  for (;;) {
    const batch=await sharedBatch();
    closed+=batch.closed;
    if (!drain || !batch.more) return {closed, more:batch.more};
  }
}

module.exports = { ledger, CANCEL_REASON, DEADLINE_MESSAGE, deadlineDue, cancelledForDeadline,
  reconcileLocked, reconcileOne, reconcilePaymentDeadlines };
