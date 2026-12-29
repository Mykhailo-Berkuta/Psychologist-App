const { runDBCommand, runDBTransaction } = require("../db/connection");
const { isFkRestrict } = require("../db/errors");
const { syncRemindersForConsultation } = require("../services/reminderService");
const { serverError } = require("../utils/respond");
const {
  validateEnum,
  validateNumber,
  validateDateTime,
  validateConsultationTiming,
  validateId,
  validateOptionalText,
} = require("../utils/validation");
const cancellationReasonMessage = "Вкажіть причину скасування консультації";
const duplicateConsultationMessage = "У цього психолога вже є консультація на цей час";
const invalidConsultationMessage = "Дані порушують обмеження бази даних";
const consultationStatuses = ["Запланована", "Проведена", "Скасована", "Перенесена"];

function isActiveSlotDuplicateError(err) {
  const constraintName = "uq_Consultation_specialist_active_slot";
  return err && (
    err.constraint === constraintName
    || String(err.message || "").includes(constraintName)
    || String(err.sqlMessage || "").includes(constraintName)
  );
}

function validateConsultationInput(body) {
  body = body || {};
  return validateId(body.client_id, "Клієнт")
    || validateId(body.specialist_id, "Психолог")
    || validateId(body.service_id, "Послуга", true)
    || validateEnum(body.status, consultationStatuses, "Статус")
    || validateDateTime(body.consultation_date, "Дата й час консультації")
    || validateNumber(body.agreed_price, "Узгоджена ціна", 0, 99999.99, { maxDecimalPlaces: 2 })
    || validateOptionalText(body.meeting_place, "Місце проведення", 255)
    || validateOptionalText(body.notes, "Нотатки", 500)
    || (body.status === "Скасована"
      ? validateOptionalText(body.cancel_reason, "Причина скасування", 255)
      : null);
}

function sendValidationError(res, message, isUpdate) {
  return isUpdate
    ? res.status(400).json({ error: message })
    : res.status(400).send(message);
}

async function validateParticipantStatuses(clientId, specialistId, existingConsultation, conn) {
  const query = conn ? conn.query.bind(conn) : runDBCommand;
  const checkClient = !existingConsultation
    || String(clientId) !== String(existingConsultation.client_id);
  const checkSpecialist = !existingConsultation
    || String(specialistId) !== String(existingConsultation.specialist_id);

  if (checkSpecialist) {
    const specialists = await query(
      "SELECT status FROM Specialist WHERE specialist_id = ?",
      [specialistId]
    );
    if (specialists.length === 0) {
      return "Психолога не знайдено";
    }
    if (specialists[0].status !== "Працює") {
      return "Психолог зараз не працює";
    }
  }

  if (checkClient) {
    const clients = await query(
      "SELECT status FROM Client WHERE client_id = ?",
      [clientId]
    );
    if (clients.length === 0) {
      return "Клієнта не знайдено";
    }
    if (clients[0].status !== "Активний") {
      return "Клієнт неактивний";
    }
  }

  return null;
}

async function getConsultationDuration(serviceId, conn) {
  if (!serviceId) {
    return { duration: 60 };
  }
  const query = conn ? conn.query.bind(conn) : runDBCommand;
  const services = await query(
    "SELECT duration_min FROM ServiceType WHERE service_id = ?",
    [serviceId]
  );
  if (services.length === 0) {
    return { error: "Послугу не знайдено" };
  }
  return { duration: Number(services[0].duration_min) };
}

async function findScheduleConflict(ownerType, ownerId, start, duration, exceptId, conn) {
  const query = conn ? conn.query.bind(conn) : runDBCommand;
  const ownerColumn = ownerType === "specialist" ? "specialist_id" : "client_id";
  const exclusion = exceptId == null ? "" : "AND c.consultation_id <> ?";
  const params = [ownerId, start, start, duration];
  if (exceptId != null) {
    params.push(exceptId);
  }

  const conflicts = await query(
    `SELECT cl.full_name AS client_name,
            DATE_FORMAT(c.consultation_date, '%H:%i') AS start_time,
            DATE_FORMAT(
              DATE_ADD(c.consultation_date, INTERVAL COALESCE(st.duration_min, 60) MINUTE),
              '%H:%i'
            ) AS end_time
     FROM Consultation c
     JOIN Client cl ON cl.client_id = c.client_id
     LEFT JOIN ServiceType st ON st.service_id = c.service_id
     WHERE c.${ownerColumn} = ?
       AND c.status NOT IN ('Скасована', 'Перенесена')
       AND ? < DATE_ADD(c.consultation_date, INTERVAL COALESCE(st.duration_min, 60) MINUTE)
       AND DATE_ADD(?, INTERVAL ? MINUTE) > c.consultation_date
       ${exclusion}
     ORDER BY c.consultation_date
     LIMIT 1`,
    params
  );
  return conflicts[0] || null;
}

async function validateConsultationSchedule({
  clientId,
  specialistId,
  serviceId,
  consultationDate,
  exceptId,
}, conn) {
  const durationResult = await getConsultationDuration(serviceId, conn);
  if (durationResult.error) {
    return durationResult.error;
  }

  const start = consultationDate.trim().replace("T", " ");
  const specialistConflict = await findScheduleConflict(
    "specialist", specialistId, start, durationResult.duration, exceptId, conn
  );
  if (specialistConflict) {
    return `Психолог зайнятий: у нього консультація з ${specialistConflict.client_name} ${specialistConflict.start_time}–${specialistConflict.end_time}`;
  }

  const clientConflict = await findScheduleConflict(
    "client", clientId, start, durationResult.duration, exceptId, conn
  );
  if (clientConflict) {
    return `У клієнта вже є консультація в цей час (${clientConflict.start_time}–${clientConflict.end_time})`;
  }

  return null;
}

// Перетворює дату й час з БД у формат РРРР-ММ-ДДTГГ:ХХ для поля <input type="datetime-local">
function toInputDateTime(d) {
  if (!d) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formatHistoryDateTime(value) {
  const dateTime = value instanceof Date
    ? toInputDateTime(value)
    : String(value || "").replace(" ", "T");
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(dateTime);
  if (!match) {
    throw new Error("Не вдалося визначити дату консультації для запису історії");
  }
  return `${match[3]}.${match[2]}.${match[1]} ${match[4]}:${match[5]}`;
}

function rescheduleFailure(status, message) {
  const error = new Error(message);
  error.rescheduleStatus = status;
  return error;
}

function consultationActionFailure(status, message) {
  const error = new Error(message);
  error.statusCode = status;
  return error;
}

function normalizeTopicIds(topicIds) {
  const values = Array.isArray(topicIds) ? topicIds : topicIds == null ? [] : [topicIds];
  return [...new Set(values.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
}

async function insertConsultationTopics(conn, consultationId, topicIds) {
  for (const topicId of topicIds) {
    await conn.query(
      "INSERT INTO ConsultationTopic (consultation_id, topic_id) VALUES (?, ?)",
      [consultationId, topicId]
    );
  }
}

// Список консультацій із клієнтами, психологами та послугами
exports.getConsultations = async (req, res, next) => {
  try {
    const conditions = {
      upcoming: "c.status = 'Запланована' AND c.consultation_date >= CURDATE()",
      overdue: "c.status = 'Запланована' AND c.consultation_date < NOW()",
      debt: "c.status = 'Проведена' AND c.agreed_price - COALESCE(pt.paid_amount, 0.00) > 0",
      past: "c.status = 'Проведена'",
      cancelled: "c.status IN ('Скасована', 'Перенесена')",
    };
    const views = {
      upcoming: { condition: conditions.upcoming, orderBy: "c.consultation_date ASC" },
      overdue: { condition: conditions.overdue, orderBy: "c.consultation_date ASC" },
      debt: {
        condition: conditions.debt,
        orderBy: "c.agreed_price - COALESCE(pt.paid_amount, 0.00) DESC, c.consultation_date ASC",
      },
      past: { condition: conditions.past, orderBy: "c.consultation_date DESC" },
      cancelled: { condition: conditions.cancelled, orderBy: "c.consultation_date DESC" },
      all: { condition: null, orderBy: "c.consultation_date DESC" },
    };
    const requestedView = typeof req.query.view === "string" ? req.query.view : "";
    const view = Object.prototype.hasOwnProperty.call(views, requestedView) ? requestedView : "upcoming";
    const selectedView = views[view];

    const tabCountRows = await runDBCommand(`
      SELECT
        COALESCE(SUM(CASE WHEN ${conditions.upcoming} THEN 1 ELSE 0 END), 0) AS upcoming,
        COALESCE(SUM(CASE WHEN ${conditions.overdue} THEN 1 ELSE 0 END), 0) AS overdue,
        COALESCE(SUM(CASE WHEN ${conditions.debt} THEN 1 ELSE 0 END), 0) AS debt,
        COALESCE(SUM(CASE WHEN ${conditions.past} THEN 1 ELSE 0 END), 0) AS past,
        COALESCE(SUM(CASE WHEN ${conditions.cancelled} THEN 1 ELSE 0 END), 0) AS cancelled,
        COALESCE(SUM(CASE WHEN 1 = 1 THEN 1 ELSE 0 END), 0) AS all_count
      FROM Consultation c
      JOIN Client cl ON c.client_id = cl.client_id
      JOIN Specialist sp ON c.specialist_id = sp.specialist_id
      LEFT JOIN (
        SELECT consultation_id,
               SUM(CASE
                 WHEN payment_type IN ('Передоплата', 'Оплата') THEN amount
                 WHEN payment_type = 'Повернення' THEN -amount
                 ELSE 0
               END) AS paid_amount
        FROM Payment
        GROUP BY consultation_id
      ) pt ON pt.consultation_id = c.consultation_id
    `);
    const countRow = tabCountRows[0];
    const tabCounts = {
      upcoming: countRow.upcoming,
      overdue: countRow.overdue,
      debt: countRow.debt,
      past: countRow.past,
      cancelled: countRow.cancelled,
      all: countRow.all_count,
    };

    const consultations = await runDBCommand(`
      SELECT c.consultation_id, cl.full_name AS client_name, sp.full_name AS specialist_name,
             st.service_name, st.format, c.agreed_price, c.consultation_date,
             DATE_ADD(c.consultation_date, INTERVAL st.duration_min MINUTE) AS end_time,
             c.status,
             c.meeting_place, c.cancel_reason, c.notes,
             COALESCE(pt.paid_amount, 0.00) AS paid_amount,
             c.agreed_price - COALESCE(pt.paid_amount, 0.00) AS balance,
             topic_list.topic_names,
             (SELECT COUNT(*) FROM Reminder r WHERE r.consultation_id = c.consultation_id) AS reminder_count,
             (SELECT COUNT(*) FROM ConsultationTopic ct WHERE ct.consultation_id = c.consultation_id) AS topic_count
      FROM Consultation c
      JOIN Client cl ON c.client_id = cl.client_id
      JOIN Specialist sp ON c.specialist_id = sp.specialist_id
      LEFT JOIN ServiceType st ON c.service_id = st.service_id
      LEFT JOIN (
        SELECT consultation_id,
               SUM(CASE
                 WHEN payment_type IN ('Передоплата', 'Оплата') THEN amount
                 WHEN payment_type = 'Повернення' THEN -amount
                 ELSE 0
               END) AS paid_amount
        FROM Payment
        GROUP BY consultation_id
      ) pt ON pt.consultation_id = c.consultation_id
      LEFT JOIN (
        SELECT ct.consultation_id,
               GROUP_CONCAT(t.topic_name ORDER BY t.topic_name SEPARATOR ', ') AS topic_names
        FROM ConsultationTopic ct
        JOIN Topic t ON t.topic_id = ct.topic_id
        GROUP BY ct.consultation_id
      ) topic_list ON topic_list.consultation_id = c.consultation_id
      ${selectedView.condition ? `WHERE ${selectedView.condition}` : ""}
      ORDER BY ${selectedView.orderBy}
    `);
    res.render("consultations", { consultations, tabCounts, view });
  } catch (err) {
    return next(err);
  }
};

async function getAddConsultationFormData(req, formData = null) {
  const clients = await runDBCommand(
    "SELECT client_id, full_name FROM Client WHERE status = 'Активний' ORDER BY full_name"
  );
  let selectedClientId = null;
  let inactiveClientWarning = false;
  const requestedClientId = formData ? formData.client_id : req.query.client_id;
  if (typeof requestedClientId === "string" && /^\d+$/.test(requestedClientId)) {
    const clientId = Number(requestedClientId);
    if (Number.isSafeInteger(clientId) && clientId > 0) {
      const requestedClients = await runDBCommand(
        "SELECT client_id, status FROM Client WHERE client_id = ?",
        [clientId]
      );
      if (requestedClients.length > 0) {
        if (requestedClients[0].status === "Активний") {
          selectedClientId = Number(requestedClients[0].client_id);
        } else {
          inactiveClientWarning = true;
        }
      }
    }
  }
  const specialists = await runDBCommand(
    "SELECT specialist_id, full_name FROM Specialist WHERE status = 'Працює' ORDER BY full_name"
  );
  const services = await runDBCommand(
    "SELECT service_id, service_name, format, price FROM ServiceType ORDER BY service_name"
  );
  const topics = await runDBCommand(
    "SELECT topic_id, topic_name, category FROM Topic ORDER BY category, topic_name"
  );

  return {
    clients,
    specialists,
    services,
    topics,
    selectedClientId,
    inactiveClientWarning,
    formData: formData || {},
    error: null,
    errorField: null,
  };
}

async function renderAddConsultationError(req, res, message, errorField = null) {
  const formData = await getAddConsultationFormData(req, req.body || {});
  return res.status(400).render("add_consultation", {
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

// Додавання консультації
exports.addConsultation = async (req, res, next) => {
  try {
    const validationError = validateConsultationInput(req.body);
    if (validationError) {
      return await renderAddConsultationError(req, res, validationError);
    }

    const {
      client_id, specialist_id, service_id, consultation_date, status,
      meeting_place, agreed_price, cancel_reason, notes,
    } = req.body;
    const topicIds = normalizeTopicIds(req.body.topic_ids);
    const reason = status === "Скасована" ? String(cancel_reason || "").trim() : null;
    if (status === "Скасована" && !reason) {
      return await renderAddConsultationError(req, res, cancellationReasonMessage, "cancel_reason");
    }

    const timingError = validateConsultationTiming(consultation_date, status);
    if (timingError) {
      return await renderAddConsultationError(req, res, timingError, "consultation_date");
    }

    const participantError = await validateParticipantStatuses(client_id, specialist_id, null);
    if (participantError) {
      const errorField = participantError.includes("Психолог") ? "specialist_id" : "client_id";
      return await renderAddConsultationError(req, res, participantError, errorField);
    }

    const scheduleError = await validateConsultationSchedule({
      clientId: client_id,
      specialistId: specialist_id,
      serviceId: service_id,
      consultationDate: consultation_date,
    });
    if (scheduleError) {
      return await renderAddConsultationError(req, res, scheduleError, "consultation_date");
    }

    await runDBTransaction(async (conn) => {
      const result = await conn.query(
        `INSERT INTO Consultation
           (client_id, specialist_id, service_id, consultation_date, status, meeting_place, agreed_price, cancel_reason, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          client_id, specialist_id, service_id || null, consultation_date.trim().replace("T", " "),
          status,
          meeting_place && meeting_place.trim() ? meeting_place.trim() : null,
          agreed_price, reason, notes && notes.trim() ? notes.trim() : null,
        ]
      );
      await insertConsultationTopics(conn, result.insertId, topicIds);
      await syncRemindersForConsultation(conn, result.insertId);
    });
    res.redirect("/consultations");
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY" && isActiveSlotDuplicateError(err)) {
      return await renderAddConsultationError(req, res, duplicateConsultationMessage, "consultation_date");
    }
    if (err.code === "ER_CHECK_CONSTRAINT_VIOLATED") {
      return await renderAddConsultationError(req, res, invalidConsultationMessage);
    }
    return next(err);
  }
};

// Форма редагування консультації
exports.showEditForm = async (req, res, next) => {
  try {
    const rows = await runDBCommand(
      `SELECT consultation_id, client_id, specialist_id, service_id,
              consultation_date, status, meeting_place, agreed_price,
              cancel_reason, notes
       FROM Consultation
       WHERE consultation_id = ?`,
      [req.params.id]
    );
    if (rows.length === 0) {
      return res.status(404).send("Консультацію не знайдено");
    }
    const clients = await runDBCommand("SELECT client_id, full_name FROM Client ORDER BY full_name");
    const specialists = await runDBCommand("SELECT specialist_id, full_name FROM Specialist ORDER BY full_name");
    const services = await runDBCommand(
      "SELECT service_id, service_name, format, price FROM ServiceType ORDER BY service_name"
    );
    const topicRows = await runDBCommand(
      "SELECT topic_id FROM ConsultationTopic WHERE consultation_id = ?",
      [req.params.id]
    );
    const topics = await runDBCommand(
      "SELECT topic_id, topic_name, category FROM Topic ORDER BY category, topic_name"
    );
    res.render("edit_consultation", {
      consultation: rows[0],
      dateValue: toInputDateTime(rows[0].consultation_date),
      clients,
      specialists,
      services,
      topics,
      selectedTopicIds: topicRows.map((row) => Number(row.topic_id)),
    });
  } catch (err) {
    return next(err);
  }
};

exports.showRescheduleForm = async (req, res, next) => {
  try {
    const consultations = await runDBCommand(
      `SELECT c.consultation_id, c.status, c.consultation_date,
              DATE_FORMAT(c.consultation_date, '%Y-%m-%dT%H:%i') AS consultation_datetime,
              (c.consultation_date > NOW()) AS consultation_is_future,
              c.agreed_price, cl.full_name AS client_name,
              sp.full_name AS specialist_name,
              COALESCE(st.service_name, 'Уточнюється') AS service_name,
              st.format
       FROM Consultation c
       JOIN Client cl ON cl.client_id = c.client_id
       JOIN Specialist sp ON sp.specialist_id = c.specialist_id
       LEFT JOIN ServiceType st ON st.service_id = c.service_id
       WHERE c.consultation_id = ?`,
      [req.params.id]
    );
    if (consultations.length === 0) {
      return res.status(404).send("Консультацію не знайдено");
    }

    const consultation = consultations[0];
    if (
      consultation.status !== "Запланована"
      || !Number(consultation.consultation_is_future)
    ) {
      return res.status(409).render("error", {
        title: "Неможливо перенести консультацію",
        message: "Перенести можна лише заплановану консультацію, що ще не почалась",
      });
    }

    res.render("reschedule_consultation", {
      consultation,
      currentDateTime: consultation.consultation_datetime,
    });
  } catch (err) {
    return next(err);
  }
};

exports.rescheduleConsultation = async (req, res) => {
  const newDateTime = String(req.body.new_consultation_date || "").trim();
  const reason = String(req.body.reason || "").trim();
  const dateError = validateDateTime(newDateTime, "Нова дата й час");
  if (dateError) {
    return res.status(400).send(dateError);
  }
  const reasonError = validateOptionalText(reason, "Причина переносу", 255);
  if (reasonError) {
    return res.status(400).send(reasonError);
  }
  const timingError = validateConsultationTiming(newDateTime, "Запланована");
  if (timingError || new Date(newDateTime).getTime() <= Date.now()) {
    return res.status(400).send(
      timingError || "Нова дата й час консультації мають бути в майбутньому"
    );
  }

  try {
    await runDBTransaction(async (conn) => {
      const currentRows = await conn.query(
        `SELECT c.consultation_id, c.client_id, c.specialist_id, c.service_id,
                c.consultation_date, c.status, c.meeting_place, c.agreed_price,
                c.cancel_reason, c.notes,
                DATE_FORMAT(c.consultation_date, '%Y-%m-%dT%H:%i') AS consultation_datetime,
                (c.consultation_date > NOW()) AS consultation_is_future
         FROM Consultation c
         WHERE c.consultation_id = ?
         FOR UPDATE`,
        [req.params.id]
      );
      if (currentRows.length === 0) {
        throw rescheduleFailure(404, "Консультацію не знайдено");
      }

      const current = currentRows[0];
      if (
        current.status !== "Запланована"
        || !Number(current.consultation_is_future)
      ) {
        throw rescheduleFailure(
          409,
          "Перенести можна лише заплановану консультацію, що ще не почалась"
        );
      }
      if (newDateTime === current.consultation_datetime) {
        throw rescheduleFailure(
          400,
          "Нова дата й час мають відрізнятися від поточної дати й часу"
        );
      }

      const participantError = await validateParticipantStatuses(
        current.client_id,
        current.specialist_id,
        null,
        conn
      );
      if (participantError) {
        throw rescheduleFailure(400, participantError);
      }

      const scheduleError = await validateConsultationSchedule({
        clientId: current.client_id,
        specialistId: current.specialist_id,
        serviceId: current.service_id,
        consultationDate: newDateTime,
        exceptId: current.consultation_id,
      }, conn);
      if (scheduleError) {
        throw rescheduleFailure(400, scheduleError);
      }

      const newDateDisplay = formatHistoryDateTime(newDateTime);
      const currentDateDisplay = formatHistoryDateTime(current.consultation_date);
      const reasonNote = reason ? `; причина: ${reason}` : "";
      const oldHistoryLine = `Перенесено на ${newDateDisplay}${reasonNote}`;
      const previousNotes = current.notes ? String(current.notes) : "";
      const availablePreviousLength = Math.max(0, 500 - oldHistoryLine.length - 1);
      const updatedOldNotes = previousNotes
        ? `${previousNotes.slice(0, availablePreviousLength)}\n${oldHistoryLine}`
        : oldHistoryLine;
      const newNotes = `Перенесено з ${currentDateDisplay}${reasonNote}`.slice(0, 500);
      const newDateForSql = newDateTime.replace("T", " ");

      await conn.query(
        `UPDATE Consultation
         SET status = 'Перенесена', notes = ?
         WHERE consultation_id = ?`,
        [updatedOldNotes, current.consultation_id]
      );
      const inserted = await conn.query(
        `INSERT INTO Consultation
           (client_id, specialist_id, service_id, consultation_date, status,
            meeting_place, agreed_price, cancel_reason, notes)
         VALUES (?, ?, ?, ?, 'Запланована', ?, ?, NULL, ?)`,
        [
          current.client_id,
          current.specialist_id,
          current.service_id,
          newDateForSql,
          current.meeting_place,
          current.agreed_price,
          newNotes,
        ]
      );
      const newConsultationId = inserted.insertId;
      await conn.query(
        `INSERT INTO ConsultationTopic (consultation_id, topic_id)
         SELECT ?, topic_id
         FROM ConsultationTopic
         WHERE consultation_id = ?`,
        [newConsultationId, current.consultation_id]
      );
      await conn.query(
        "UPDATE Payment SET consultation_id = ? WHERE consultation_id = ?",
        [newConsultationId, current.consultation_id]
      );
      await syncRemindersForConsultation(conn, current.consultation_id);
      await syncRemindersForConsultation(conn, newConsultationId);
    });
    res.redirect("/consultations");
  } catch (err) {
    if (err.rescheduleStatus) {
      return res.status(err.rescheduleStatus).send(err.message);
    }
    if (err.code === "ER_DUP_ENTRY" && isActiveSlotDuplicateError(err)) {
      return res.status(400).send(duplicateConsultationMessage);
    }
    serverError(res, err, "Перенесення консультації", false);
  }
};

// Оновлення консультації (запит PUT)
exports.updateConsultation = async (req, res) => {
  try {
    const validationError = validateConsultationInput(req.body);
    if (validationError) {
      return sendValidationError(res, validationError, true);
    }

    const {
      client_id, specialist_id, service_id, consultation_date, status,
      meeting_place, agreed_price, cancel_reason, notes,
    } = req.body;
    const topicIds = normalizeTopicIds(req.body.topic_ids);
    const reason = status === "Скасована" ? String(cancel_reason || "").trim() : null;
    if (status === "Скасована" && !reason) {
      return sendValidationError(res, cancellationReasonMessage, true);
    }

    const existingRows = await runDBCommand(
      `SELECT consultation_id, client_id, specialist_id, status,
              DATE_FORMAT(consultation_date, '%Y-%m-%dT%H:%i') AS consultation_datetime
       FROM Consultation
       WHERE consultation_id = ?`,
      [req.params.id]
    );
    if (existingRows.length === 0) {
      return res.status(404).json({ error: "Консультацію не знайдено" });
    }
    const existingConsultation = existingRows[0];
    const dateChanged = consultation_date !== existingConsultation.consultation_datetime;
    const statusChanged = status !== existingConsultation.status;

    if (dateChanged || statusChanged) {
      const timingError = validateConsultationTiming(consultation_date, status);
      if (timingError) {
        return sendValidationError(res, timingError, true);
      }
    }

    const participantError = await validateParticipantStatuses(
      client_id, specialist_id, existingConsultation
    );
    if (participantError) {
      return sendValidationError(res, participantError, true);
    }

    const scheduleError = await validateConsultationSchedule({
      clientId: client_id,
      specialistId: specialist_id,
      serviceId: service_id,
      consultationDate: consultation_date,
      exceptId: req.params.id,
    });
    if (scheduleError) {
      return sendValidationError(res, scheduleError, true);
    }

    await runDBTransaction(async (conn) => {
      await conn.query(
        `UPDATE Consultation
         SET client_id = ?, specialist_id = ?, service_id = ?, consultation_date = ?, status = ?,
             meeting_place = ?, agreed_price = ?, cancel_reason = ?, notes = ?
         WHERE consultation_id = ?`,
        [
          client_id, specialist_id, service_id || null, consultation_date.trim().replace("T", " "),
          status,
          meeting_place && meeting_place.trim() ? meeting_place.trim() : null,
          agreed_price, reason, notes && notes.trim() ? notes.trim() : null, req.params.id,
        ]
      );
      await conn.query(
        "DELETE FROM ConsultationTopic WHERE consultation_id = ?",
        [req.params.id]
      );
      await insertConsultationTopics(conn, req.params.id, topicIds);
      await syncRemindersForConsultation(conn, req.params.id);
    });
    res.json({ redirect: "/consultations" });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY" && isActiveSlotDuplicateError(err)) {
      return res.status(400).json({ error: duplicateConsultationMessage });
    }
    if (err.code === "ER_CHECK_CONSTRAINT_VIOLATED") {
      return res.status(400).json({ error: invalidConsultationMessage });
    }
    serverError(res, err, "Оновлення консультації", true);
  }
};

exports.completeConsultation = async (req, res) => {
  try {
    const result = await runDBTransaction(async (conn) => {
      const rows = await conn.query(
        `SELECT c.consultation_id, c.status, c.consultation_date,
                c.consultation_date <= NOW() AS has_started,
                c.agreed_price - COALESCE((
                  SELECT SUM(CASE
                    WHEN p.payment_type IN ('Передоплата', 'Оплата') THEN p.amount
                    WHEN p.payment_type = 'Повернення' THEN -p.amount
                    ELSE 0
                  END)
                  FROM Payment p
                  WHERE p.consultation_id = c.consultation_id
                ), 0.00) AS balance
         FROM Consultation c
         WHERE c.consultation_id = ?
         FOR UPDATE`,
        [req.params.id]
      );
      if (rows.length === 0) {
        throw consultationActionFailure(404, "Консультацію не знайдено");
      }

      const consultation = rows[0];
      if (consultation.status !== "Запланована" || !consultation.has_started) {
        throw consultationActionFailure(
          409,
          "Позначити проведеною можна лише заплановану консультацію, що вже почалась"
        );
      }

      await conn.query(
        `UPDATE Consultation
         SET status = 'Проведена', cancel_reason = NULL
         WHERE consultation_id = ?`,
        [req.params.id]
      );
      await syncRemindersForConsultation(conn, req.params.id);
      return { balance: Number(consultation.balance) };
    });

    res.json({
      ok: true,
      message: "Консультацію позначено проведеною",
      balance: result.balance,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    serverError(res, err, "Позначення консультації проведеною", true);
  }
};

exports.cancelConsultation = async (req, res) => {
  const reason = String((req.body && req.body.reason) || "").trim();
  if (!reason) {
    return res.status(400).json({ error: "Вкажіть причину скасування" });
  }
  if (reason.length > 255) {
    return res.status(400).json({ error: "Причина скасування має містити не більше 255 символів" });
  }

  try {
    const paid = await runDBTransaction(async (conn) => {
      const rows = await conn.query(
        `SELECT c.consultation_id, c.status,
                COALESCE((
                  SELECT SUM(CASE
                    WHEN p.payment_type IN ('Передоплата', 'Оплата') THEN p.amount
                    WHEN p.payment_type = 'Повернення' THEN -p.amount
                    ELSE 0
                  END)
                  FROM Payment p
                  WHERE p.consultation_id = c.consultation_id
                ), 0.00) AS paid
         FROM Consultation c
         WHERE c.consultation_id = ?
         FOR UPDATE`,
        [req.params.id]
      );
      if (rows.length === 0) {
        throw consultationActionFailure(404, "Консультацію не знайдено");
      }
      if (rows[0].status !== "Запланована") {
        throw consultationActionFailure(409, "Скасувати можна лише заплановану консультацію");
      }

      await conn.query(
        `UPDATE Consultation
         SET status = 'Скасована', cancel_reason = ?
         WHERE consultation_id = ?`,
        [reason, req.params.id]
      );
      await syncRemindersForConsultation(conn, req.params.id);
      return Number(rows[0].paid);
    });

    const message = paid > 0
      ? `Консультацію скасовано. Є сплата ${paid.toFixed(2)} грн: оформіть повернення`
      : "Консультацію скасовано";
    res.json({ ok: true, message, paid });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    serverError(res, err, "Скасування консультації", true);
  }
};

// Видалення консультації (запит DELETE)
exports.deleteConsultation = async (req, res) => {
  try {
    await runDBCommand("DELETE FROM Consultation WHERE consultation_id = ?", [req.params.id]);
    res.json({ redirect: "/consultations" });
  } catch (err) {
    if (isFkRestrict(err)) {
      try {
        const rows = await runDBCommand(
          "SELECT COUNT(*) AS payment_count FROM Payment WHERE consultation_id = ?",
          [req.params.id]
        );
        return res.status(409).json({
          error: `Неможливо видалити консультацію: до неї прив'язано оплати (${rows[0].payment_count}). Спочатку видаліть оплати або змініть статус консультації на «Скасована».`,
        });
      } catch (countError) {
        return serverError(res, countError, "Підрахунок оплат консультації", true);
      }
    }
    serverError(res, err, "Видалення консультації", true);
  }
};