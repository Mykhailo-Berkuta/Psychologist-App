"use strict";

const {
  STATUS, isActive, isBusinessError, fail, id, cents, databaseCents, decimal, FORM_PRICE_MAX,
  optionalText, requiredText, sqlDateTime, transaction,
} = require("./businessRules");
const {
  lockParticipants, assertWorkingParticipants, lockExisting, serviceDuration,
  checkFutureSlot, validateTopics,
} = require("./bookingService");
const { reconcileLocked, reconcileOne, cancelledForDeadline, DEADLINE_MESSAGE } = require("./paymentDeadlineService");
const { syncRemindersForConsultation } = require("./reminderService");

function withField(field,callback){
  try{return callback();}catch(error){if(isBusinessError(error)&&!error.field)error.field=field;throw error;}
}
function input(body = {}, isNew = false) {
  body = body || {};
  const submittedTopics = body.topic_ids == null || body.topic_ids === "" ? [] :
    Array.isArray(body.topic_ids) ? body.topic_ids : [body.topic_ids];
  if(submittedTopics.length>128)fail(400,"Занадто багато тем (до 128)","topic_ids");
  const topics = [...new Set(submittedTopics.map(value => withField("topic_ids",()=>id(value, "Тема"))))];
  if (isNew && body.status != null && body.status !== STATUS.PLANNED) fail(400, "Нова консультація має статус «Запланована»");
  if (body.cancel_reason != null && body.cancel_reason !== "") fail(400, "Для скасування використовуйте окрему дію");
  return {
    clientId: withField("client_id",()=>id(body.client_id, "Клієнт")), specialistId: withField("specialist_id",()=>id(body.specialist_id, "Психолог")),
    serviceId: withField("service_id",()=>id(body.service_id, "Послуга", true)), start: sqlDateTime(body.consultation_date),
    price: withField("agreed_price",()=>cents(body.agreed_price, { label: "Узгоджена ціна", ...(isNew ? { max: FORM_PRICE_MAX } : {}) })),
    meetingPlace: withField("meeting_place",()=>optionalText(body.meeting_place, "Місце проведення", 255)),
    notes: withField("notes",()=>optionalText(body.notes, "Нотатки", 500,{multiline:true})), topicIds: topics,
    submittedStatus: body.status,
  };
}
async function replaceTopics(conn, consultationId, ids, existing = null) {
  if (existing) await validateTopics(conn, ids, existing);
  else await validateTopics(conn, ids);
  if (existing) await conn.query("DELETE FROM ConsultationTopic WHERE consultation_id = ?", [consultationId]);
  for (const topicId of ids) {
    await conn.query("INSERT INTO ConsultationTopic (consultation_id, topic_id) VALUES (?, ?)", [consultationId, topicId]);
  }
}
function assertOpen(consultation) {
  if (!isActive(consultation.status)) fail(409, "Консультація вже закрита; ця дія недоступна");
}

// After transaction rollback only, recheck a stale unpaid occupied interval
// with its own normal lock order. Revalidate the whole booking on retry.
async function retryDeadlineCollision(action) {
  for (let attempt=0;;attempt++) {
    try { return await action(); }
    catch (error) {
      if (!Number.isInteger(error.deadlineConflictId) || attempt>=2 ||
          error.transactionRollbackFailed || error.transactionCommitFailed) throw error;
      await reconcileOne(error.deadlineConflictId);
    }
  }
}

const missedDeadline = Symbol("missed payment deadline");
async function existingTransaction(consultationId, newOwners, callback) {
  const result = await retryDeadlineCollision(()=>transaction(async conn => {
    const { consultation, locked } = await lockExisting(conn, consultationId, newOwners);
    const state = await reconcileLocked(conn, consultation);
    // Commit automatic cancellation BEFORE returning an action conflict.
    // Throwing inside the transaction would roll back the cancellation.
    if (cancelledForDeadline(state.consultation)) return missedDeadline;
    return callback(conn, state.consultation, locked, state.clock, state.financial);
  }));
  if (result === missedDeadline) fail(409, DEADLINE_MESSAGE);
  return result;
}

async function create(body) {
  const data = input(body, true);
  return retryDeadlineCollision(()=>transaction(async conn => {
    const locked = await lockParticipants(conn, [data.specialistId], [data.clientId]);
    assertWorkingParticipants(locked, data.specialistId, data.clientId);
    const duration = await serviceDuration(conn, data.serviceId);
    await validateTopics(conn, data.topicIds);
    await checkFutureSlot(conn, { ...data, duration });
    const result = await conn.query(
      "INSERT INTO Consultation (client_id, specialist_id, service_id, consultation_date, status, meeting_place, agreed_price, agreed_duration_min, agreed_duration_is_estimated, notes) " +
      "VALUES (?, ?, ?, ?, 'Запланована', ?, ?, ?, 0, ?)",
      [data.clientId, data.specialistId, data.serviceId, data.start, data.meetingPlace, decimal(data.price), duration, data.notes]);
    for (const topicId of data.topicIds) {
      await conn.query("INSERT INTO ConsultationTopic (consultation_id, topic_id) VALUES (?, ?)", [result.insertId, topicId]);
    }
    await syncRemindersForConsultation(conn, result.insertId);
    return result.insertId;
  }));
}

async function update(rawId, body) {
  const consultationId = id(rawId, "Консультація");
  const data = input(body);
  return existingTransaction(consultationId, data, async (conn, current, locked, clock, financial) => {
    assertOpen(current);
    if (data.submittedStatus != null && data.submittedStatus !== current.status) fail(409, "Змінюйте статус окремою дією");
    if (data.start !== current.start_sql) fail(409, "Щоб змінити час, використовуйте дію «Перенести»", "consultation_date");
    const clientChanged = data.clientId !== Number(current.client_id);
    const specialistChanged = data.specialistId !== Number(current.specialist_id);
    const serviceChanged = data.serviceId !== (current.service_id == null ? null : Number(current.service_id));
    const structureChanged = clientChanged || specialistChanged || serviceChanged;
    const priceChanged = data.price !== databaseCents(current.agreed_price);
    if ((structureChanged || priceChanged) && current.start_sql <= clock.now_sql) fail(409, "Після початку консультації не можна змінювати учасників, послугу або узгоджену ціну");
    if (structureChanged && (financial.count > 0 || current.status === STATUS.CONFIRMED || current.rescheduled_from_id != null)) {
      fail(409, "Не можна змінити учасників або послугу підтвердженої, перенесеної чи оплаченої консультації");
    }
    if (priceChanged && (financial.net < 0n || data.price < financial.net || data.price > FORM_PRICE_MAX)) {
      fail(409, "Узгоджена ціна не може бути нижчою за чисту суму оплат чи перевищувати допустиму межу","agreed_price");
    }
    let duration = Number(current.agreed_duration_min);
    let estimated = Number(current.agreed_duration_is_estimated);
    if (serviceChanged) { duration = await serviceDuration(conn, data.serviceId); estimated = 0; }
    if (structureChanged) {
      assertWorkingParticipants(locked, data.specialistId, data.clientId);
      await checkFutureSlot(conn, { ...data, duration, exceptId: consultationId });
    }
    const previousTopics = (await conn.query("SELECT topic_id FROM ConsultationTopic WHERE consultation_id = ?", [consultationId])).map(row => row.topic_id);
    await replaceTopics(conn, consultationId, data.topicIds, previousTopics);
    await conn.query(
      "UPDATE Consultation SET client_id=?, specialist_id=?, service_id=?, meeting_place=?, agreed_price=?, agreed_duration_min=?, agreed_duration_is_estimated=?, notes=? WHERE consultation_id=?",
      [data.clientId, data.specialistId, data.serviceId, data.meetingPlace, decimal(data.price), duration, estimated, data.notes, consultationId]);
    await syncRemindersForConsultation(conn, consultationId, {force:clientChanged || specialistChanged});
  });
}

async function reschedule(rawId, body = {}) {
  body = body || {};
  const consultationId = id(rawId, "Консультація");
  const start = sqlDateTime(body.new_consultation_date, "Нова дата й час");
  const reason = withField("reason",()=>requiredText(body.reason, "Причина переносу", 255,{multiline:true}));
  return existingTransaction(consultationId, null, async (conn, current, locked, clock, financial) => {
    assertOpen(current);
    if (current.start_sql <= clock.now_sql) fail(409, "Перенести можна лише консультацію, що ще не почалася");
    if (current.start_sql === start) fail(400, "Нова дата й час мають відрізнятися від поточної дати й часу");
    const existing = await conn.query("SELECT consultation_id FROM Consultation WHERE rescheduled_from_id = ?", [consultationId]);
    if (existing.length) fail(409, "Цю консультацію вже перенесено");
    const specialistId = Number(current.specialist_id), clientId = Number(current.client_id);
    assertWorkingParticipants(locked, specialistId, clientId);
    if (financial.net < 0n || financial.net > databaseCents(current.agreed_price)) fail(409, "Потрібно звірити історичні оплати перед перенесенням");
    // Preserve the agreed snapshot, even if the service's catalogue duration
    // or price changed, or that service has been archived.
    const duration = Number(current.agreed_duration_min);
    await checkFutureSlot(conn, { clientId, specialistId, start, duration, exceptId: consultationId });

    await conn.query("UPDATE Consultation SET status='Перенесена', reschedule_reason=? WHERE consultation_id=?", [reason, consultationId]);
    const created = await conn.query(
      "INSERT INTO Consultation (client_id,specialist_id,service_id,consultation_date,status,meeting_place,agreed_price,agreed_duration_min,agreed_duration_is_estimated,rescheduled_from_id,notes) " +
      "VALUES (?,?,?,?,'Запланована',?,?,?,?,?,?)",
      [clientId, specialistId, current.service_id, start, current.meeting_place, current.agreed_price,
        duration, current.agreed_duration_is_estimated, consultationId, current.notes]);
    await conn.query("INSERT INTO ConsultationTopic (consultation_id, topic_id) SELECT ?,topic_id FROM ConsultationTopic WHERE consultation_id=?", [created.insertId, consultationId]);
    // The only allowed payment reallocation: transfer the ledger atomically
    // with an explicit successor; leave each payment's origin and facts alone.
    await conn.query("UPDATE Payment SET consultation_id=? WHERE consultation_id=?", [created.insertId, consultationId]);
    await syncRemindersForConsultation(conn, consultationId);
    await syncRemindersForConsultation(conn, created.insertId);
    return created.insertId;
  });
}

async function confirm(rawId) {
  const consultationId = id(rawId, "Консультація");
  return existingTransaction(consultationId, null, async (conn, current, locked, clock, financial) => {
    if (current.status === STATUS.CONFIRMED) return; // identical repeat, no side effects
    if (current.status !== STATUS.PLANNED) fail(409, "Підтвердити можна лише заплановану консультацію");
    if (current.start_sql <= clock.now_sql) fail(409, "Підтвердження можливе лише до початку консультації");
    assertWorkingParticipants(locked, Number(current.specialist_id), Number(current.client_id));
    await conn.query("UPDATE Consultation SET status='Підтверджена' WHERE consultation_id=?", [consultationId]);
    await syncRemindersForConsultation(conn, consultationId);
  });
}

async function complete(rawId) {
  const consultationId = id(rawId, "Консультація");
  return existingTransaction(consultationId, null, async (conn, current, locked, clock, financial) => {
    assertOpen(current);
    if (current.end_sql > clock.now_sql) fail(409, "Консультацію можна позначити проведеною лише після її завершення");
    const { net } = financial;
    const price = databaseCents(current.agreed_price);
    if (net !== price) {
      if (net < 0n) fail(409, "Історична сума оплат некоректна, потрібна звірка");
      if (net < price) fail(409, DEADLINE_MESSAGE);
      fail(409, "Чиста оплата перевищує узгоджену ціну. Потрібна звірка або повернення надлишку.");
    }
    await conn.query("UPDATE Consultation SET status='Проведена' WHERE consultation_id=?", [consultationId]);
    await syncRemindersForConsultation(conn, consultationId);
    return { balance: 0 };
  });
}

async function closeWithoutService(rawId, status, reason = null) {
  const consultationId = id(rawId, "Консультація");
  return existingTransaction(consultationId, null, async (conn, current, locked, clock, financial) => {
    assertOpen(current);
    if (status === STATUS.NO_SHOW && current.end_sql > clock.now_sql) {
      fail(409, "Позначити неявку можна після часу завершення консультації");
    }
    const { net } = financial;
    await conn.query("UPDATE Consultation SET status=?, cancel_reason=? WHERE consultation_id=?", [status, reason, consultationId]);
    await syncRemindersForConsultation(conn, consultationId);
    // Cancellation/no-show is NOT a cash movement. The remaining collected
    // amount is explicitly pending refund, recorded by a later Payment.
    return { pendingRefund: decimal(net > 0n ? net : 0n), invalidLegacyBalance: net < 0n };
  });
}
function cancel(rawId, body = {}) { return closeWithoutService(rawId, STATUS.CANCELLED, requiredText((body || {}).reason, "Причина скасування", 255,{multiline:true})); }
function noShow(rawId) { return closeWithoutService(rawId, STATUS.NO_SHOW); }

async function remove(rawId) {
  const consultationId = id(rawId, "Консультація");
  return existingTransaction(consultationId, null, async (conn, current, locked, clock, financial) => {
    if (current.status !== STATUS.PLANNED || current.start_sql <= clock.now_sql) {
      fail(409, "Видалити можна лише майбутню непідтверджену консультацію. Для історії використовуйте скасування.");
    }
    const linked = await conn.query(
      "SELECT (EXISTS(SELECT 1 FROM Payment WHERE consultation_id=? OR origin_consultation_id=?) OR EXISTS(SELECT 1 FROM Consultation WHERE rescheduled_from_id=?) OR EXISTS(SELECT 1 FROM Reminder WHERE consultation_id=? AND (delivery_status<>'Очікує' OR dispatch_state IN ('claimed','unknown') OR attempt_count>0))) AS has_history",
      [consultationId, consultationId, consultationId, consultationId]);
    if (current.rescheduled_from_id != null || Number(linked[0].has_history)) fail(409, "Консультацію з фінансовою історією, перенесенням або відправленим нагадуванням видаляти не можна");
    await conn.query("DELETE FROM Consultation WHERE consultation_id=?", [consultationId]);
  });
}

module.exports = { create, update, reschedule, confirm, complete, cancel, noShow, remove };
