const { runDBCommand } = require("../db/connection");
const { isFkRestrict } = require("../db/errors");

// Перетворює дату з БД у формат РРРР-ММ-ДД для поля <input type="date">
function toInputDate(d) {
  if (!d) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

// Список клієнтів
exports.getClients = async (req, res) => {
  try {
    const clients = await runDBCommand(`
      SELECT cl.*,
             TIMESTAMPDIFF(YEAR, cl.birth_date, CURDATE()) AS age,
             (SELECT COUNT(*)
              FROM Consultation c
              WHERE c.client_id = cl.client_id) AS consultations_count,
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
                AND c.status = 'Запланована'
                AND DATE(c.consultation_date) >= CURDATE()) AS days_to_next
      FROM Client cl
    `);
    res.render("clients", { clients });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Форма додавання клієнта
exports.showAddForm = (req, res) => {
  res.render("add_client", { registrationDate: toInputDate(new Date()) });
};

// Додавання клієнта
exports.addClient = async (req, res) => {
  try {
    const {
      full_name, birth_date, gender, phone, email, contact_source,
      contact_method, registration_date, status,
    } = req.body;
    await runDBCommand(
      `INSERT INTO Client
         (full_name, birth_date, gender, phone, email, contact_source, contact_method, registration_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        full_name, birth_date || null, gender || null, phone, email || null,
        contact_source || null, contact_method, registration_date, status,
      ]
    );
    res.redirect("/clients");
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Консультації конкретного клієнта
exports.getClientConsultations = async (req, res) => {
  try {
    const clients = await runDBCommand(
      `SELECT cl.*,
              TIMESTAMPDIFF(YEAR, cl.birth_date, CURDATE()) AS age,
              (SELECT COUNT(*)
               FROM Consultation c
               WHERE c.client_id = cl.client_id) AS consultations_count,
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
                 AND c.status = 'Запланована'
                 AND DATE(c.consultation_date) >= CURDATE()) AS days_to_next
       FROM Client cl
       WHERE cl.client_id = ?`,
      [req.params.id]
    );
    if (clients.length === 0) {
      return res.status(404).send("Клієнта не знайдено");
    }
    const consultations = await runDBCommand(
      `SELECT c.consultation_id, c.consultation_date,
             DATE_ADD(c.consultation_date, INTERVAL st.duration_min MINUTE) AS end_time,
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
       ORDER BY c.consultation_date`,
      [req.params.id]
    );
    res.render("client_consultations", { client: clients[0], consultations });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Форма редагування клієнта
exports.showEditForm = async (req, res) => {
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
    });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Оновлення клієнта (запит PUT)
exports.updateClient = async (req, res) => {
  try {
    const {
      full_name, birth_date, gender, phone, email, contact_source,
      contact_method, registration_date, status,
    } = req.body;
    await runDBCommand(
      `UPDATE Client
       SET full_name = ?, birth_date = ?, gender = ?, phone = ?, email = ?, contact_source = ?,
           contact_method = ?, registration_date = ?, status = ?
       WHERE client_id = ?`,
      [
        full_name, birth_date || null, gender || null, phone, email || null,
        contact_source || null, contact_method, registration_date, status, req.params.id,
      ]
    );
    res.json({ redirect: "/clients" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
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
        console.error(countError);
        return res.status(500).json({ error: countError.message });
      }
    }
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};