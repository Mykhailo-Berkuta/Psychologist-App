async function send(reminder) {
  let destination;
  if (reminder.channel === "Email") {
    destination = reminder.email && reminder.email.trim();
    if (!destination) {
      throw new Error("Для відправлення Email потрібна адреса електронної пошти клієнта");
    }
  } else if (reminder.channel === "SMS" || reminder.channel === "Telegram") {
    destination = reminder.phone && reminder.phone.trim();
    if (!destination) {
      throw new Error(`Для відправлення через ${reminder.channel} потрібен телефон клієнта`);
    }
  } else {
    throw new Error(`Невідомий канал нагадування: ${reminder.channel}`);
  }

  // Для реальної інтеграції потрібно замінити лише цю заглушку відправки.
  console.log(`[REMINDER] ${reminder.channel} → ${destination}: ${reminder.message_text}`);
  return { success: true };
}

module.exports = { send };
