const CHANNEL_BY_CONTACT_METHOD = {
  Телефон: "SMS",
  Telegram: "Telegram",
  Email: "Email",
};
const senderStub = require("./senderStub");
const { runDBCommand } = require("../db/connection");

function parseDateTime(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return new Date(value.getTime());
  }
  if (typeof value !== "string") {
    throw new Error("Некоректна дата консультації для нагадування");
  }

  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/
  );
  if (!match) {
    throw new Error("Некоректна дата консультації для нагадування");
  }
  const [, year, month, day, hour, minute, second = "0"] = match;
  const date = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second)
  );
  if (
    date.getFullYear() !== Number(year)
    || date.getMonth() !== Number(month) - 1
    || date.getDate() !== Number(day)
    || date.getHours() !== Number(hour)
    || date.getMinutes() !== Number(minute)
    || date.getSeconds() !== Number(second)
  ) {
    throw new Error("Некоректна дата консультації для нагадування");
  }
  return date;
}

function formatDate(value) {
  return `${String(value.getDate()).padStart(2, "0")}.${String(value.getMonth() + 1).padStart(2, "0")}.${value.getFullYear()}`;
}

function formatTime(value) {
  return `${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
}

function toSqlDateTime(value) {
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")} ${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}:${String(value.getSeconds()).padStart(2, "0")}`;
}

function buildReminders(consultation, client, specialist) {
  const consultationDate = parseDateTime(consultation.consultation_date);
  const channel = CHANNEL_BY_CONTACT_METHOD[client.contact_method];
  if (!channel) {
    throw new Error("Невідомий спосіб зв'язку клієнта для нагадування");
  }

  const now = new Date();
  const appointmentDate = formatDate(consultationDate);
  const appointmentTime = formatTime(consultationDate);
  const place = consultation.meeting_place
    ? `\nМісце: ${consultation.meeting_place}`
    : "";
  const psychologistName = specialist.full_name || "—";
  const reminders = [
    { reminder_type: "За добу", offset: 24 * 60 * 60 * 1000, prefix: "Завтра:" },
    { reminder_type: "За годину", offset: 60 * 60 * 1000, prefix: "Через годину:" },
  ];

  return reminders
    .map((reminder) => {
      const sentTime = new Date(consultationDate.getTime() - reminder.offset);
      return {
        reminder_type: reminder.reminder_type,
        channel,
        sent_time: sentTime,
        message_text: `${reminder.prefix} Нагадуємо про консультацію ${appointmentDate} о ${appointmentTime} (психолог ${psychologistName})${place}`,
      };
    })
    .filter((reminder) => reminder.sent_time >= now);
}

async function syncRemindersForConsultation(conn, consultationId) {
  await conn.query(
    `DELETE FROM Reminder
     WHERE consultation_id = ? AND delivery_status = 'Очікує'`,
    [consultationId]
  );

  const rows = await conn.query(
    `SELECT c.consultation_id, c.consultation_date, c.meeting_place, c.status,
            cl.contact_method, sp.full_name AS specialist_name
     FROM Consultation c
     JOIN Client cl ON cl.client_id = c.client_id
     JOIN Specialist sp ON sp.specialist_id = c.specialist_id
     WHERE c.consultation_id = ?`,
    [consultationId]
  );
  if (rows.length === 0) {
    throw new Error("Консультацію для синхронізації нагадувань не знайдено");
  }
  const consultation = rows[0];
  if (!["Запланована", "Підтверджена"].includes(consultation.status)) {
    return [];
  }

  const reminders = buildReminders(
    consultation,
    { contact_method: consultation.contact_method },
    { full_name: consultation.specialist_name }
  );
  for (const reminder of reminders) {
    await conn.query(
      `INSERT INTO Reminder
         (consultation_id, reminder_type, channel, sent_time, delivery_status, message_text)
       VALUES (?, ?, ?, ?, 'Очікує', ?)`,
      [
        consultationId,
        reminder.reminder_type,
        reminder.channel,
        toSqlDateTime(reminder.sent_time),
        reminder.message_text,
      ]
    );
  }
  return reminders;
}

async function syncRemindersForClient(conn, clientId) {
  const consultations = await conn.query(
    `SELECT consultation_id
     FROM Consultation
     WHERE client_id = ?
       AND status IN ('Запланована','Підтверджена')
       AND consultation_date > NOW()`,
    [clientId]
  );
  for (const consultation of consultations) {
    await syncRemindersForConsultation(conn, consultation.consultation_id);
  }
}

async function syncRemindersForSpecialist(conn, specialistId) {
  const consultations = await conn.query(
    `SELECT consultation_id
     FROM Consultation
     WHERE specialist_id = ?
       AND status IN ('Запланована','Підтверджена')
       AND consultation_date > NOW()`,
    [specialistId]
  );
  for (const consultation of consultations) {
    await syncRemindersForConsultation(conn, consultation.consultation_id);
  }
}

async function sendReminder(reminderId, allowedStatuses) {
  if (!Array.isArray(allowedStatuses) || allowedStatuses.length === 0) {
    throw new Error("Для відправлення потрібно вказати дозволені статуси");
  }

  const reminders = await runDBCommand(
    `SELECT r.reminder_id, r.channel, r.message_text, r.delivery_status,
            c.status AS consultation_status, c.consultation_date,
            cl.phone, cl.email
     FROM Reminder r
     JOIN Consultation c ON c.consultation_id = r.consultation_id
     JOIN Client cl ON cl.client_id = c.client_id
     WHERE r.reminder_id = ?`,
    [reminderId]
  );
  if (reminders.length === 0) {
    return { ok: false, status: null, message: "Нагадування не знайдено" };
  }

  const reminder = reminders[0];
  if (!allowedStatuses.includes(reminder.delivery_status)) {
    return {
      ok: false,
      status: reminder.delivery_status,
      message: "Статус нагадування змінився, відправлення не виконано",
    };
  }

  const statusPlaceholders = allowedStatuses.map(() => "?").join(", ");
  try {
    await senderStub.send(reminder);
  } catch (sendError) {
    await runDBCommand(
      `UPDATE Reminder
       SET delivery_status = 'Помилка'
       WHERE reminder_id = ? AND delivery_status IN (${statusPlaceholders})`,
      [reminderId, ...allowedStatuses]
    );
    return {
      ok: false,
      status: "Помилка",
      message: `Не вдалося відправити: ${sendError.message}`,
    };
  }

  const updateResult = await runDBCommand(
    `UPDATE Reminder
     SET delivery_status = 'Надіслано', sent_time = NOW()
     WHERE reminder_id = ? AND delivery_status IN (${statusPlaceholders})`,
    [reminderId, ...allowedStatuses]
  );
  if (updateResult.affectedRows === 0) {
    return {
      ok: false,
      status: reminder.delivery_status,
      message: "Нагадування вже оброблено, повторне оновлення не виконано",
    };
  }

  return {
    ok: true,
    status: "Надіслано",
    message: "Нагадування надіслано",
  };
}

module.exports = {
  buildReminders,
  sendReminder,
  syncRemindersForClient,
  syncRemindersForConsultation,
  syncRemindersForSpecialist,
};
