const { runDBCommand } = require("../db/connection");
const { transaction, isBusinessError, fail, id } = require("../services/businessRules");
const { checkDeactivation } = require("../services/bookingService");
const { isFkRestrict } = require("../db/errors");
const { syncRemindersForClient } = require("../services/reminderService");
const { serverError } = require("../utils/respond");
const {
  validateRequiredText,
  validateOptionalText,
  validatePhone,
  validateEmail,
  validateEnum,
  validateDate,
} = require("../utils/validation");

// Перетворює дату з БД у формат РРРР-ММ-ДД для поля <input type="date">
function toInputDate(d) {
  if (!d) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

function validateClientInput(body) {
  body = body || {};
  return validateRequiredText(body.full_name, "ПІБ", 150)
    || validatePhone(body.phone)
    || validateEmail(body.email)
    || validateDate(body.birth_date, "Дата народження", {
      minDate: "1900-01-01",
      maxToday: true,
    })
    || validateDate(body.registration_date, "Дата реєстрації", {
      required: true,
      maxToday: true,
    })
    || validateEnum(body.gender, ["Жінка", "Чоловік", "Інше"], "Стать", true)
    || validateEnum(body.contact_method, ["Телефон", "Telegram", "Email"], "Спосіб зв'язку")
    || validateEnum(body.status, ["Активний", "На паузі", "Завершив терапію"], "Статус")
    || validateOptionalText(body.contact_source, "Джерело", 100);
}

// Список клієнтів
exports.getClients = async (req, res, next) => {
  try {
    const clients = await runDBCommand(`
      SELECT cl.*,
             TIMESTAMPDIFF(YEAR, cl.birth_date, CURDATE()) AS age,
             (SELECT COUNT(*)
              FROM Consultation c
              WHERE c.client_id = cl.client_id) AS consultations_count,
             (SELECT COUNT(*)
              FROM Consultation c
              WHERE c.client_id = cl.client_id
                AND c.status = 'Проведена') AS held_count,
             COALESCE(
               (SELECT SUM(c.agreed_price)
                FROM Consultation c
                WHERE c.client_id = cl.client_id
                  AND c.status NOT IN ('Скасована', 'Перенесена')),
               0
             ) AS total_cost,
             (SELECT DATEDIFF(DATE(MIN(c.consultation_date)), CURDATE())
              FROM Consultation c
              WHERE c.client_id = cl.client_id
                AND c.status IN ('Запланована','Підтверджена')
                AND DATE(c.consultation_date) >= CURDATE()) AS days_to_next,
             COALESCE(debt_summary.debt, 0.00) AS debt
      FROM Client cl
      LEFT JOIN (
        SELECT c.client_id,
               SUM(c.agreed_price - COALESCE(pt.paid_amount, 0.00)) AS debt
        FROM Consultation c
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
        WHERE c.status = 'Проведена'
          AND c.agreed_price - COALESCE(pt.paid_amount, 0.00) > 0
        GROUP BY c.client_id
      ) debt_summary ON debt_summary.client_id = cl.client_id
    `);
    res.render("clients", { clients });
  } catch (err) {
    return next(err);
  }
};

// Форма додавання клієнта
exports.showAddForm = (req, res) => {
  const todayDate = toInputDate(new Date());
  res.render("add_client", { registrationDate: todayDate, todayDate, formData: {}, error: null });
};

// Додавання клієнта
exports.addClient = async (req, res, next) => {
  try {
    const validationError = validateClientInput(req.body);
    if (validationError) {
      const todayDate = toInputDate(new Date());
      return res.status(400).render("add_client", {
        registrationDate: todayDate,
        todayDate,
        formData: req.body || {},
        error: validationError,
      });
    }

    const {
      full_name, birth_date, gender, phone, email, contact_source,
      contact_method, registration_date, status,
    } = req.body;
    await runDBCommand(
      `INSERT INTO Client
         (full_name, birth_date, gender, phone, email, contact_source, contact_method, registration_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        full_name.trim(), birth_date && birth_date.trim() ? birth_date.trim() : null,
        gender || null, phone.trim(),
        email && email.trim() ? email.trim() : null,
        contact_source && contact_source.trim() ? contact_source.trim() : null,
        contact_method, registration_date.trim(), status,
      ]
    );
    res.redirect("/clients");
  } catch (err) {
    return next(err);
  }
};

// Консультації конкретного клієнта
exports.getClientConsultations = async (req, res, next) => {
  try {
    const clients = await runDBCommand(
      `SELECT cl.*,
              TIMESTAMPDIFF(YEAR, cl.birth_date, CURDATE()) AS age
       FROM Client cl
       WHERE cl.client_id = ?`,
      [req.params.id]
    );
    if (clients.length === 0) {
      return res.status(404).render("error", {
        title: "Клієнта не знайдено",
        message: "Клієнта з таким ідентифікатором не існує.",
      });
    }
    const metricsRows = await runDBCommand(
      `SELECT
         COALESCE(SUM(CASE WHEN c.status = 'Проведена' THEN 1 ELSE 0 END), 0) AS held_count,
         COALESCE(SUM(CASE WHEN c.status IN ('Запланована','Підтверджена') THEN 1 ELSE 0 END), 0) AS planned_count,
         COALESCE(SUM(COALESCE(pt.paid_amount, 0.00)), 0.00) AS paid_total,
         COALESCE(SUM(CASE
           WHEN c.status = 'Проведена'
             AND c.agreed_price - COALESCE(pt.paid_amount, 0.00) > 0
           THEN c.agreed_price - COALESCE(pt.paid_amount, 0.00)
           ELSE 0
         END), 0.00) AS debt,
         MIN(CASE
           WHEN c.status IN ('Запланована','Підтверджена') AND c.consultation_date >= NOW()
           THEN c.consultation_date
           ELSE NULL
         END) AS nearest_consultation
       FROM Consultation c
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
       WHERE c.client_id = ?`,
      [req.params.id]
    );
    const consultations = await runDBCommand(
      `SELECT c.consultation_id, c.consultation_date,
             DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE) AS end_time,
             (c.consultation_date <= NOW()) AS has_started,
             (DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE) <= NOW()) AS has_ended,
             c.rescheduled_from_id,c.reschedule_reason,c.cancel_reason,
             (SELECT child.consultation_id FROM Consultation child WHERE child.rescheduled_from_id=c.consultation_id) AS rescheduled_to_id,
             (EXISTS(SELECT 1 FROM Payment p WHERE p.consultation_id=c.consultation_id OR p.origin_consultation_id=c.consultation_id)
               OR EXISTS(SELECT 1 FROM Consultation child WHERE child.rescheduled_from_id=c.consultation_id)
               OR EXISTS(SELECT 1 FROM Reminder r WHERE r.consultation_id=c.consultation_id AND r.delivery_status<>'Очікує')
               OR c.rescheduled_from_id IS NOT NULL) AS has_history,
             c.status, c.notes, c.agreed_price,
              COALESCE(pt.paid_amount, 0.00) AS paid_amount,
              c.agreed_price - COALESCE(pt.paid_amount, 0.00) AS balance,
              sp.full_name AS specialist_name, st.service_name, st.format,
              topic_list.topic_names
       FROM Consultation c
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
       WHERE c.client_id = ?
       ORDER BY
         CASE WHEN c.status IN ('Запланована','Підтверджена') THEN 0 ELSE 1 END ASC,
         CASE WHEN c.status IN ('Запланована','Підтверджена') THEN c.consultation_date END ASC,
         CASE WHEN c.status NOT IN ('Запланована','Підтверджена') THEN c.consultation_date END DESC`,
      [req.params.id]
    );
    res.render("client_consultations", { client: clients[0], metrics: metricsRows[0], consultations });
  } catch (err) {
    return next(err);
  }
};

// Форма редагування клієнта
exports.showEditForm = async (req, res, next) => {
  try {
    const clients = await runDBCommand(
      "SELECT * FROM Client WHERE client_id = ?", [req.params.id]
    );
    if (clients.length === 0) {
      return res.status(404).send("Клієнта не знайдено");
    }
    const client = clients[0];
    res.render("edit_client", {
      client,
      birth: toInputDate(client.birth_date),
      registrationDate: toInputDate(client.registration_date),
      todayDate: toInputDate(new Date()),
    });
  } catch (err) {
    return next(err);
  }
};

// Оновлення клієнта (запит PUT)
exports.updateClient = async (req, res) => {
  try {
    const validationError = validateClientInput(req.body);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const {
      full_name, birth_date, gender, phone, email, contact_source,
      contact_method, registration_date, status,
    } = req.body;
    const updatedPhone = phone.trim();
    const updatedEmail = email && email.trim() ? email.trim() : null;
    await transaction(async (conn) => {
      const existingClients = await conn.query(
        `SELECT phone, email, contact_method, status
         FROM Client
         WHERE client_id = ? FOR UPDATE`,
        [id(req.params.id, "Клієнт")]
      );
      if (!existingClients.length) fail(404, "Клієнта не знайдено");
      if (status !== "Активний" && existingClients[0].status !== status) {
        await checkDeactivation(conn, "client_id", id(req.params.id, "Клієнт"));
      }
      await conn.query(
        `UPDATE Client
         SET full_name = ?, birth_date = ?, gender = ?, phone = ?, email = ?, contact_source = ?,
             contact_method = ?, registration_date = ?, status = ?
         WHERE client_id = ?`,
        [
          full_name.trim(), birth_date && birth_date.trim() ? birth_date.trim() : null,
          gender || null, updatedPhone, updatedEmail,
          contact_source && contact_source.trim() ? contact_source.trim() : null,
          contact_method, registration_date.trim(), status, req.params.id,
        ]
      );

      const oldClient = existingClients[0];
      if (oldClient && (
        oldClient.phone !== updatedPhone
        || oldClient.email !== updatedEmail
        || oldClient.contact_method !== contact_method
      )) {
        await syncRemindersForClient(conn, req.params.id);
      }
    });
    res.json({ redirect: "/clients" });
  } catch (err) {
    if (isBusinessError(err)) return res.status(err.statusCode).json({error:err.message});
    serverError(res, err, "Оновлення клієнта", true);
  }
};

// Видалення клієнта (запит DELETE)
exports.deleteClient = async (req, res) => {
  try {
    await runDBCommand("DELETE FROM Client WHERE client_id = ?", [req.params.id]);
    res.json({ redirect: "/clients" });
  } catch (err) {
    if (isFkRestrict(err)) {
      try {
        const rows = await runDBCommand(
          "SELECT COUNT(*) AS consultation_count FROM Consultation WHERE client_id = ?",
          [req.params.id]
        );
        return res.status(409).json({
          error: `Неможливо видалити клієнта: у нього є консультації (${rows[0].consultation_count}). Щоб припинити роботу з клієнтом, змініть його статус на «Завершив терапію».`,
        });
      } catch (countError) {
        return serverError(res, countError, "Підрахунок консультацій клієнта", true);
      }
    }
    serverError(res, err, "Видалення клієнта", true);
  }
};
