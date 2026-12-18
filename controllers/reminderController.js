const { runDBCommand } = require("../db/connection");
const { sendReminder } = require("../services/reminderService");

exports.getReminders = async (req, res) => {
  try {
    const reminders = await runDBCommand(
      `SELECT r.reminder_id, r.reminder_type, r.channel,
              r.delivery_status, r.message_text,
              DATE_FORMAT(c.consultation_date, '%Y-%m-%d %H:%i') AS consultation_date,
              DATE_FORMAT(c.consultation_date, '%Y-%m-%dT%H:%i') AS consultation_date_iso,
              DATE_FORMAT(r.sent_time, '%Y-%m-%d %H:%i') AS sent_time,
              DATE_FORMAT(r.sent_time, '%Y-%m-%dT%H:%i') AS sent_time_iso,
              cl.full_name AS client_name
       FROM Reminder r
       JOIN Consultation c ON c.consultation_id = r.consultation_id
       JOIN Client cl ON cl.client_id = c.client_id
       ORDER BY r.sent_time DESC, r.reminder_id DESC`
    );
    const summary = {
      "Очікує": 0,
      "Надіслано": 0,
      "Помилка": 0,
    };
    reminders.forEach((reminder) => {
      if (Object.prototype.hasOwnProperty.call(summary, reminder.delivery_status)) {
        summary[reminder.delivery_status] += 1;
      }
    });
    res.render("reminders", { reminders, summary });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

exports.retryReminder = async (req, res) => {
  const reminderId = Number(req.params.id);
  if (!Number.isInteger(reminderId) || reminderId < 1) {
    return res.status(404).json({ error: "Нагадування не знайдено" });
  }

  try {
    const rows = await runDBCommand(
      `SELECT r.delivery_status, c.status AS consultation_status,
              c.consultation_date > NOW() AS consultation_is_future
       FROM Reminder r
       JOIN Consultation c ON c.consultation_id = r.consultation_id
       WHERE r.reminder_id = ?`,
      [reminderId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Нагадування не знайдено" });
    }

    const reminder = rows[0];
    if (reminder.delivery_status !== "Помилка") {
      return res.status(409).json({
        error: "Повторити можна лише нагадування зі статусом «Помилка»",
      });
    }
    if (
      reminder.consultation_status !== "Запланована"
      || !Number(reminder.consultation_is_future)
    ) {
      return res.status(409).json({
        error: "Консультація вже не актуальна, повторна відправка неможлива",
      });
    }

    const result = await sendReminder(reminderId, ["Помилка"]);
    res.json({ ok: result.ok, message: result.message });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Не вдалося повторно надіслати нагадування" });
  }
};
