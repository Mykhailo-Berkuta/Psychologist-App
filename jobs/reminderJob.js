const cron = require("node-cron");
const { runDBCommand } = require("../db/connection");
const { sendReminder } = require("../services/reminderService");

let isRunning = false;

async function checkReminders() {
  if (isRunning) return;
  isRunning = true;

  try {
    await runDBCommand(
      `UPDATE Reminder r
       JOIN Consultation c ON c.consultation_id = r.consultation_id
       SET r.delivery_status = 'Помилка'
       WHERE r.delivery_status = 'Очікує'
         AND c.consultation_date <= NOW()`
    );

    const reminders = await runDBCommand(
      `SELECT r.reminder_id, r.channel, r.message_text, r.sent_time,
              cl.phone, cl.email
       FROM Reminder r
       JOIN Consultation c ON c.consultation_id = r.consultation_id
       JOIN Client cl ON cl.client_id = c.client_id
       WHERE r.delivery_status = 'Очікує'
         AND r.sent_time <= NOW()
         AND c.status IN ('Запланована','Підтверджена')
       ORDER BY r.sent_time ASC
       LIMIT 50`
    );

    for (const reminder of reminders) {
      try {
        const result = await sendReminder(reminder.reminder_id, ["Очікує"]);
        if (!result.ok) {
          console.error(
            `Не вдалося надіслати нагадування ${reminder.reminder_id}:`,
            result.message
          );
        }
      } catch (err) {
        console.error(
          `Помилка обробки нагадування ${reminder.reminder_id}:`,
          err
        );
      }
    }
  } catch (err) {
    console.error("Помилка перевірки нагадувань:", err);
  } finally {
    isRunning = false;
  }
}

function startReminderJob() {
  const task = cron.schedule("* * * * *", checkReminders);
  void checkReminders();
  return task;
}

module.exports = { startReminderJob };
