"use strict";

const { OCCUPIED_SQL, ACTIVE_SQL, fail, dbClock, databaseCents, deadlineDue, BusinessError } = require("./businessRules");

function sortedUnique(ids) {
  return [...new Set(ids.map(Number))].sort((a, b) => a - b);
}

async function lockParticipants(conn, specialistIds, clientIds) {
  const specialists = new Map(), clients = new Map();
  // Deterministic order: all Specialists by PK, then all Clients by PK.
  // Read each row FOR UPDATE before any schedule check or mutation.
  for (const specialistId of sortedUnique(specialistIds)) {
    const rows = await conn.query("SELECT specialist_id, status FROM Specialist WHERE specialist_id = ? FOR UPDATE", [specialistId]);
    if (!rows.length) fail(404, "Психолога не знайдено", "specialist_id");
    specialists.set(specialistId, rows[0]);
  }
  for (const clientId of sortedUnique(clientIds)) {
    const rows = await conn.query("SELECT client_id, status FROM Client WHERE client_id = ? FOR UPDATE", [clientId]);
    if (!rows.length) fail(404, "Клієнта не знайдено", "client_id");
    clients.set(clientId, rows[0]);
  }
  return { specialists, clients };
}
function assertWorkingParticipants(locked, specialistId, clientId) {
  if (locked.specialists.get(specialistId).status !== "Працює") fail(409, "Психолог зараз не працює", "specialist_id");
  if (locked.clients.get(clientId).status !== "Активний") fail(409, "Клієнт неактивний", "client_id");
}

async function lockConsultation(conn, id) {
  const rows = await conn.query(
    "SELECT c.*, DATE_FORMAT(c.consultation_date, '%Y-%m-%d %H:%i:%s') AS start_sql, " +
    "DATE_FORMAT(DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE), '%Y-%m-%d %H:%i:%s') AS end_sql " +
    "FROM Consultation c WHERE c.consultation_id = ? FOR UPDATE", [id]);
  if (!rows.length) fail(404, "Консультацію не знайдено");
  if (!rows[0].end_sql) fail(409, "Некоректна збережена тривалість консультації");
  return rows[0];
}

// Lifecycle operations use the same participant locks as creation. The first
// read is only a way to find the locks: re-check owner IDs after locking.
async function lockExisting(conn, consultationId, newOwners = null) {
  const candidates = await conn.query("SELECT specialist_id, client_id FROM Consultation WHERE consultation_id = ?", [consultationId]);
  if (!candidates.length) fail(404, "Консультацію не знайдено");
  const old = candidates[0];
  const locked = await lockParticipants(conn,
    [old.specialist_id, ...(newOwners ? [newOwners.specialistId] : [])],
    [old.client_id, ...(newOwners ? [newOwners.clientId] : [])]);
  const consultation = await lockConsultation(conn, consultationId);
  if (Number(consultation.specialist_id) !== Number(old.specialist_id) || Number(consultation.client_id) !== Number(old.client_id)) {
    fail(409, "Учасники консультації змінилися. Оновіть сторінку та повторіть.");
  }
  return { consultation, locked };
}

async function serviceDuration(conn, serviceId) {
  if (serviceId == null) return 60;
  const rows = await conn.query("SELECT duration_min, is_archived FROM ServiceType WHERE service_id = ? FOR UPDATE", [serviceId]);
  if (!rows.length) fail(404, "Послугу не знайдено", "service_id");
  if (Number(rows[0].is_archived)) fail(409, "Послугу архівовано", "service_id");
  const duration = Number(rows[0].duration_min);
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > 480) fail(409, "Некоректна тривалість послуги","service_id");
  return duration;
}

async function checkFutureSlot(conn, { clientId, specialistId, start, duration, exceptId = null }) {
  // NOW() read AFTER waiting for the participant locks, not at request start.
  const clock = await dbClock(conn);
  if (start <= clock.now_sql) fail(400, "Дата й час консультації мають бути в майбутньому", "consultation_date");
  const end = (await conn.query(
    "SELECT DATE_FORMAT(DATE_ADD(CAST(? AS DATETIME), INTERVAL ? MINUTE), '%Y-%m-%d %H:%i:%s') AS end_sql", [start, duration]))[0].end_sql;
  if (!end || end <= start) fail(400, "Некоректний інтервал консультації", "consultation_date");

  const excluded = exceptId === null ? "" : " AND c.consultation_id <> ?";
  for (const [column, owner, message] of [
    ["specialist_id", specialistId, "Психолог зайнятий"],
    ["client_id", clientId, "Клієнт уже має консультацію"],
  ]) {
    const params = [owner, end, start, ...(exceptId === null ? [] : [exceptId])];
    const conflicts = await conn.query(
      "SELECT DATE_FORMAT(c.consultation_date, '%d.%m.%Y %H:%i') AS start_label, " +
      "DATE_FORMAT(DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE),'%d.%m.%Y %H:%i') AS end_label, " +
      "c.consultation_id,c.status,c.agreed_price,DATE_FORMAT(c.consultation_date,'%Y-%m-%d %H:%i:%s') AS start_sql," +
      "DATE_FORMAT(NOW(),'%Y-%m-%d %H:%i:%s') AS now_sql," +
      "(SELECT COALESCE(SUM(CASE WHEN p.payment_type='Повернення' THEN -p.amount ELSE p.amount END),0) FROM Payment p WHERE p.consultation_id=c.consultation_id) AS net_paid " +
      "FROM Consultation c WHERE c." + column + " = ? AND c.status IN " + OCCUPIED_SQL +
      " AND c.consultation_date < ? AND DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE) > ?" +
      excluded + " ORDER BY c.consultation_date LIMIT 1", params);
    // READ COMMITTED and the shared participant locks serialize these writes.
    if (conflicts.length) {
      const conflict=conflicts[0];
      if (deadlineDue(conflict, databaseCents(conflict.net_paid), conflict.now_sql)) {
        // Never ignore an occupied interval. Reconciliation needs both owners,
        // so release this booking transaction before trying to close it.
        const error=new BusinessError(409,"Час може звільнитися після автоскасування. Оновіть сторінку та повторіть запис.","consultation_date");
        error.deadlineConflictId=Number(conflict.consultation_id);
        throw error;
      }
      fail(409, message + " (" + conflict.start_label + " — " + conflict.end_label + ")", "consultation_date");
    }
  }
}

async function checkDeactivation(conn, ownerColumn, ownerId) {
  // Caller already locks the owner row (same lock acquired by scheduling).
  if (!["client_id", "specialist_id"].includes(ownerColumn)) throw new Error("Invalid owner column");
  const rows = await conn.query(
    "SELECT consultation_id FROM Consultation WHERE " + ownerColumn + " = ? AND status IN " + ACTIVE_SQL + " LIMIT 1",
    [ownerId]);
  if (rows.length) fail(409, "Спочатку завершіть, перенесіть до іншого доступного учасника або скасуйте відкриті консультації");
}

async function validateTopics(conn, ids, existing = []) {
  const previous = new Set(existing.map(Number));
  for (const topicId of sortedUnique(ids)) {
    const rows = await conn.query("SELECT is_archived FROM Topic WHERE topic_id = ? FOR UPDATE", [topicId]);
    if (!rows.length) fail(404, "Тему консультації не знайдено","topic_ids");
    if (Number(rows[0].is_archived) && !previous.has(topicId)) fail(409, "Архівовану тему не можна додати","topic_ids");
  }
}

module.exports = {
  lockParticipants, assertWorkingParticipants, lockConsultation, lockExisting,
  serviceDuration, checkFutureSlot, checkDeactivation, validateTopics,
};
