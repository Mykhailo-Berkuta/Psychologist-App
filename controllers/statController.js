const { runDBCommand } = require("../db/connection");

const defaultStartDate = "2026-01-01";
const defaultEndDate = "2026-12-31";

function isValidISODate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [year, month, day] = value.split("-").map(Number);
  if (year < 1000 || year > 9999) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function getPeriod(query) {
  const noDatesProvided = query.startDate === undefined && query.endDate === undefined;
  const startDate = noDatesProvided ? defaultStartDate : query.startDate;
  const endDate = noDatesProvided ? defaultEndDate : query.endDate;

  if (!isValidISODate(startDate) || !isValidISODate(endDate)) {
    return {
      startDate: typeof startDate === "string" ? startDate : "",
      endDate: typeof endDate === "string" ? endDate : "",
      error: "Вкажіть коректні дати «Період з» і «по».",
    };
  }
  if (startDate > endDate) {
    return {
      startDate,
      endDate,
      error: "Дата «Період з» не може бути пізніше за дату «по».",
    };
  }
  return { startDate, endDate, error: null };
}

function buildSpecialistTotals(stats) {
  const totals = stats.reduce((sum, row) => {
    sum.consultations_total += Number(row.consultations_total);
    sum.consultations_held += Number(row.consultations_held);
    sum.consultations_cancelled += Number(row.consultations_cancelled);
    sum.duration_minutes += Number(row.duration_minutes);
    sum.income_cents += Math.round(Number(row.income) * 100);
    return sum;
  }, {
    consultations_total: 0,
    consultations_held: 0,
    consultations_cancelled: 0,
    duration_minutes: 0,
    income_cents: 0,
  });

  return {
    consultations_total: totals.consultations_total,
    consultations_held: totals.consultations_held,
    consultations_cancelled: totals.consultations_cancelled,
    duration_display: `${Math.floor(totals.duration_minutes / 60)} год ${String(totals.duration_minutes % 60).padStart(2, "0")} хв`,
    income: totals.income_cents / 100,
  };
}

function renderPeriodError(res, view, period) {
  return res.status(400).render(view, {
    stats: null,
    summary: null,
    startDate: period.startDate,
    endDate: period.endDate,
    error: period.error,
  });
}

// Звіт з навантаження психологів за період; підзапит платежів згортає суми до одного рядка на консультацію.
exports.getSpecialistsStat = async (req, res) => {
  const period = getPeriod(req.query);
  if (period.error) {
    return renderPeriodError(res, "stat_specialists", period);
  }

  try {
    // Умова періоду в ON зберігає у звіті психологів без консультацій у вибраному проміжку.
    const stats = await runDBCommand(
      `SELECT report.*,
              CONCAT(
                FLOOR(report.duration_minutes / 60), ' год ',
                LPAD(MOD(report.duration_minutes, 60), 2, '0'), ' хв'
              ) AS duration_display
       FROM (
         SELECT sp.specialist_id, sp.full_name, sp.status,
                COUNT(c.consultation_id) AS consultations_total,
                SUM(CASE WHEN c.status = 'Проведена' THEN 1 ELSE 0 END) AS consultations_held,
                SUM(CASE WHEN c.status = 'Скасована' THEN 1 ELSE 0 END) AS consultations_cancelled,
                COALESCE(
                  SUM(CASE
                    WHEN c.status = 'Проведена' THEN COALESCE(st.duration_min, 0)
                    ELSE 0
                  END),
                  0
                ) AS duration_minutes,
                COALESCE(SUM(COALESCE(payment_totals.net, 0)), 0) AS income
         FROM Specialist sp
         LEFT JOIN Consultation c
           ON c.specialist_id = sp.specialist_id
          AND DATE(c.consultation_date) BETWEEN ? AND ?
         LEFT JOIN ServiceType st ON st.service_id = c.service_id
         LEFT JOIN (
           SELECT consultation_id,
                  SUM(CASE WHEN payment_type = 'Повернення' THEN -amount ELSE amount END) AS net
           FROM Payment
           GROUP BY consultation_id
         ) payment_totals ON payment_totals.consultation_id = c.consultation_id
         GROUP BY sp.specialist_id, sp.full_name, sp.status
       ) report
       ORDER BY report.full_name`,
      [period.startDate, period.endDate]
    );
    res.render("stat_specialists", {
      stats,
      summary: buildSpecialistTotals(stats),
      startDate: period.startDate,
      endDate: period.endDate,
      error: null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Звіт про активність клієнтів, оплату та останню проведену консультацію.
exports.getClientsStat = async (req, res) => {
  try {
    // Згорнутий підзапит платежів уникає множення консультацій на кількість оплат.
    const stats = await runDBCommand(`
      SELECT cl.client_id, cl.full_name, cl.status,
             COUNT(c.consultation_id) AS consultations_count,
             DATE_FORMAT(
               MAX(CASE WHEN c.status = 'Проведена' THEN c.consultation_date END),
               '%Y-%m-%d'
             ) AS last_completed_iso,
             DATE_FORMAT(
               MAX(CASE WHEN c.status = 'Проведена' THEN c.consultation_date END),
               '%d.%m.%Y'
             ) AS last_completed_display,
             COALESCE(SUM(payment_totals.net), 0) AS net_paid
      FROM Client cl
      LEFT JOIN Consultation c ON c.client_id = cl.client_id
      LEFT JOIN (
        SELECT consultation_id,
               SUM(CASE WHEN payment_type = 'Повернення' THEN -amount ELSE amount END) AS net
        FROM Payment
        GROUP BY consultation_id
      ) payment_totals ON payment_totals.consultation_id = c.consultation_id
      GROUP BY cl.client_id, cl.full_name, cl.status
      ORDER BY consultations_count DESC, cl.full_name
    `);
    res.render("stat_clients", { stats });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Аналіз кількості, узгодженої ціни та частки скасувань за кожним видом послуги за період.
exports.getServicesStat = async (req, res) => {
  const period = getPeriod(req.query);
  if (period.error) {
    return renderPeriodError(res, "stat_services", period);
  }

  try {
    // Дати в ON залишають послуги без консультацій; UNION ALL додає консультації без обраної послуги.
    const stats = await runDBCommand(
      `SELECT report.service_id, report.service_name, report.format, report.base_price,
              report.consultations_count, report.average_agreed_price, report.cancelled_percent
       FROM (
         SELECT st.service_id, st.service_name, st.format, st.price AS base_price,
                COUNT(c.consultation_id) AS consultations_count,
                AVG(c.agreed_price) AS average_agreed_price,
                CASE
                  WHEN COUNT(c.consultation_id) = 0 THEN NULL
                  ELSE ROUND(
                    100.0 * SUM(CASE WHEN c.status = 'Скасована' THEN 1 ELSE 0 END)
                    / COUNT(c.consultation_id),
                    1
                  )
                END AS cancelled_percent
         FROM ServiceType st
         LEFT JOIN Consultation c
           ON c.service_id = st.service_id
          AND DATE(c.consultation_date) BETWEEN ? AND ?
         GROUP BY st.service_id, st.service_name, st.format, st.price

         UNION ALL

         SELECT NULL AS service_id, 'Без вказаної послуги' AS service_name,
                NULL AS format, NULL AS base_price,
                COUNT(c.consultation_id) AS consultations_count,
                AVG(c.agreed_price) AS average_agreed_price,
                CASE
                  WHEN COUNT(c.consultation_id) = 0 THEN NULL
                  ELSE ROUND(
                    100.0 * SUM(CASE WHEN c.status = 'Скасована' THEN 1 ELSE 0 END)
                    / COUNT(c.consultation_id),
                    1
                  )
                END AS cancelled_percent
         FROM Consultation c
         WHERE c.service_id IS NULL
           AND DATE(c.consultation_date) BETWEEN ? AND ?
         HAVING COUNT(c.consultation_id) > 0
       ) report
       ORDER BY report.consultations_count DESC, report.service_name`,
      [period.startDate, period.endDate, period.startDate, period.endDate]
    );
    res.render("stat_services", {
      stats,
      startDate: period.startDate,
      endDate: period.endDate,
      error: null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Звіт про частоту використання тем і кількість різних клієнтів.
exports.getTopicsStat = async (req, res) => {
  try {
    // LEFT JOIN залишає в результаті теми, до яких ще не прив'язано консультацій.
    const stats = await runDBCommand(`
      SELECT t.topic_id, t.topic_name, t.category,
             COUNT(DISTINCT ct.consultation_id) AS consultations_count,
             COUNT(DISTINCT c.client_id) AS clients_count
      FROM Topic t
      LEFT JOIN ConsultationTopic ct ON ct.topic_id = t.topic_id
      LEFT JOIN Consultation c ON c.consultation_id = ct.consultation_id
      GROUP BY t.topic_id, t.topic_name, t.category
      ORDER BY consultations_count DESC, t.topic_name
    `);
    res.render("stat_topics", { stats });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};
