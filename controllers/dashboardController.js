const { runDBCommand } = require("../db/connection");

exports.getDashboard = async (req, res, next) => {
  try {
    const [
      activeClients,
      consultationsToday,
      consultationsNextWeek,
      failedReminders,
      monthlyIncome,
      upcomingConsultations,
      debts,
      overdueConsultations,
      overdueConsultationCount,
    ] = await Promise.all([
      runDBCommand(
        `SELECT COUNT(*) AS total
         FROM Client
         WHERE status = 'Активний'`
      ),
      runDBCommand(
        `SELECT COUNT(*) AS total
         FROM Consultation
         WHERE status IN ('Запланована','Підтверджена')
           AND consultation_date >= CURDATE()
           AND consultation_date < DATE_ADD(CURDATE(), INTERVAL 1 DAY)`
      ),
      runDBCommand(
        `SELECT COUNT(*) AS total
         FROM Consultation
         WHERE status IN ('Запланована','Підтверджена')
           AND consultation_date >= CURDATE()
           AND consultation_date < DATE_ADD(CURDATE(), INTERVAL 7 DAY)`
      ),
      runDBCommand(
        `SELECT COUNT(*) AS total
         FROM Reminder
         WHERE delivery_status = 'Помилка'`
      ),
      runDBCommand(
        `SELECT COALESCE(
                  SUM(CASE
                    WHEN payment_type IN ('Передоплата', 'Оплата') THEN amount
                    WHEN payment_type = 'Повернення' THEN -amount
                    ELSE 0
                  END),
                  0
                ) AS total
         FROM Payment
         WHERE payment_date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')
           AND payment_date < DATE_ADD(LAST_DAY(CURDATE()), INTERVAL 1 DAY)`
      ),
      runDBCommand(
        `SELECT c.consultation_id, c.client_id,
                DATE_FORMAT(c.consultation_date, '%Y-%m-%dT%H:%i') AS consultation_date_iso,
                DATE_FORMAT(c.consultation_date, '%d.%m.%Y %H:%i') AS consultation_date,
                c.status, cl.full_name AS client_name, sp.full_name AS specialist_name,
                COALESCE(st.service_name, 'Уточнюється') AS service_name
         FROM Consultation c
         JOIN Client cl ON cl.client_id = c.client_id
         JOIN Specialist sp ON sp.specialist_id = c.specialist_id
         LEFT JOIN ServiceType st ON st.service_id = c.service_id
         WHERE c.status IN ('Запланована','Підтверджена')
           AND c.consultation_date >= NOW()
         ORDER BY c.consultation_date ASC
         LIMIT 8`
      ),
      runDBCommand(
        `SELECT c.consultation_id, c.client_id,
                DATE_FORMAT(c.consultation_date, '%d.%m.%Y %H:%i') AS consultation_date,
                DATE_FORMAT(c.consultation_date, '%Y-%m-%dT%H:%i') AS consultation_date_iso,
                cl.full_name AS client_name,
                c.agreed_price - COALESCE(payment_totals.net_paid, 0) AS balance
         FROM Consultation c
         JOIN Client cl ON cl.client_id = c.client_id
         LEFT JOIN (
           SELECT consultation_id,
                  SUM(CASE
                    WHEN payment_type IN ('Передоплата', 'Оплата') THEN amount
                    WHEN payment_type = 'Повернення' THEN -amount
                    ELSE 0
                  END) AS net_paid
           FROM Payment
           GROUP BY consultation_id
         ) payment_totals ON payment_totals.consultation_id = c.consultation_id
         WHERE c.status = 'Проведена'
           AND c.agreed_price - COALESCE(payment_totals.net_paid, 0) > 0
         ORDER BY balance DESC, c.consultation_date ASC
         LIMIT 8`
      ),
      runDBCommand(
        `SELECT c.consultation_id, c.client_id,
                c.consultation_date,
                DATE_FORMAT(c.consultation_date, '%d.%m.%Y %H:%i') AS consultation_date_label,
                cl.full_name AS client_name, sp.full_name AS specialist_name,
                c.agreed_price - COALESCE((SELECT SUM(CASE WHEN p.payment_type='Повернення' THEN -p.amount ELSE p.amount END) FROM Payment p WHERE p.consultation_id=c.consultation_id),0.00) AS balance
         FROM Consultation c
         JOIN Client cl ON cl.client_id = c.client_id
         JOIN Specialist sp ON sp.specialist_id = c.specialist_id
         WHERE c.status IN ('Запланована','Підтверджена')
           AND DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE) <= NOW()
         ORDER BY c.consultation_date ASC
         LIMIT 6`
      ),
      runDBCommand(
        `SELECT COUNT(*) AS total
         FROM Consultation
         WHERE status IN ('Запланована','Підтверджена')
           AND DATE_ADD(consultation_date, INTERVAL agreed_duration_min MINUTE) <= NOW()`
      ),
    ]);

    res.render("dashboard", {
      counters: {
        activeClients: activeClients[0].total,
        consultationsToday: consultationsToday[0].total,
        consultationsNextWeek: consultationsNextWeek[0].total,
        failedReminders: failedReminders[0].total,
        monthlyIncome: monthlyIncome[0].total,
      },
      upcomingConsultations,
      debts,
      overdueConsultations,
      overdueConsultationCount: overdueConsultationCount[0].total,
    });
  } catch (err) {
    next(err);
  }
};
