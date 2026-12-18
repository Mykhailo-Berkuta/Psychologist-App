const cron = require("node-cron");
const { runDBCommand } = require("../db/connection");
const senderStub = require("../services/senderStub");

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
         AND c.status = 'Запланована'
       ORDER BY r.sent_time ASC
       LIMIT 50`
    );

    for (const reminder of reminders) {
      try {
        await senderStub.send(reminder);
      } catch (sendError) {
        console.error(
          `Не вдалося надіслати нагадування ${reminder.reminder_id}:`,
          sendError.message
        );
        try {
          await runDBCommand(
            `UPDATE Reminder
             SET delivery_status = 'Помилка'
             WHERE reminder_id = ? AND delivery_status = 'Очікує'`,
            [reminder.reminder_id]
          );
        } catch (updateError) {
          console.error(
            `Не вдалося оновити статус нагадування ${reminder.reminder_id}:`,
            updateError
          );
        }
        continue;
      }

      try {
        await runDBCommand(
          `UPDATE Reminder
           SET delivery_status = 'Надіслано', sent_time = NOW()
           WHERE reminder_id = ? AND delivery_status = 'Очікує'`,
          [reminder.reminder_id]
        );
      } catch (updateError) {
        console.error(
          `Не вдалося оновити статус нагадування ${reminder.reminder_id}:`,
          updateError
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
