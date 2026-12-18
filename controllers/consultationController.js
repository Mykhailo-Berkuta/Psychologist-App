const { runDBCommand } = require("../db/connection");
const cancellationReasonMessage = "Вкажіть причину скасування консультації";
const duplicateConsultationMessage = "У цього психолога вже є консультація на цей час";
const invalidConsultationMessage = "Дані порушують обмеження бази даних";

// Перетворює дату й час з БД у формат РРРР-ММ-ДДTГГ:ХХ для поля <input type="datetime-local">
function toInputDateTime(d) {
  if (!d) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Список консультацій із клієнтами, психологами та послугами
exports.getConsultations = async (req, res) => {
  try {
    const consultations = await runDBCommand(`
      SELECT c.consultation_id, cl.full_name AS client_name, sp.full_name AS specialist_name,
             st.service_name, st.format, c.agreed_price, c.consultation_date, c.status,
             c.meeting_place, c.cancel_reason, c.notes,
             COALESCE(pt.paid_amount, 0.00) AS paid_amount,
             c.agreed_price - COALESCE(pt.paid_amount, 0.00) AS balance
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
      ORDER BY c.consultation_date
    `);
    res.render("consultations", { consultations });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Форма додавання консультації
exports.showAddForm = async (req, res) => {
  try {
    const clients = await runDBCommand(
      "SELECT client_id, full_name FROM Client WHERE status = 'Активний' ORDER BY full_name"
    );
    const specialists = await runDBCommand(
      "SELECT specialist_id, full_name FROM Specialist WHERE status = 'Працює' ORDER BY full_name"
    );
    const services = await runDBCommand(
      "SELECT service_id, service_name, format, price FROM ServiceType ORDER BY service_name"
    );
    res.render("add_consultation", { clients, specialists, services });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Додавання консультації
exports.addConsultation = async (req, res) => {
  try {
    const {
      client_id, specialist_id, service_id, consultation_date, status,
      meeting_place, agreed_price, cancel_reason, notes,
    } = req.body;
    const reason = status === "Скасована" ? String(cancel_reason || "").trim() : null;
    if (status === "Скасована" && !reason) {
      return res.status(400).send(cancellationReasonMessage);
    }

    await runDBCommand(
      `INSERT INTO Consultation
         (client_id, specialist_id, service_id, consultation_date, status, meeting_place, agreed_price, cancel_reason, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        client_id, specialist_id, service_id || null, consultation_date.replace("T", " "),
        status, meeting_place || null, agreed_price, reason, notes || null,
      ]
    );
    res.redirect("/consultations");
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).send(duplicateConsultationMessage);
    }
    if (err.code === "ER_CHECK_CONSTRAINT_VIOLATED") {
      return res.status(400).send(invalidConsultationMessage);
    }
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Форма редагування консультації
exports.showEditForm = async (req, res) => {
  try {
    const rows = await runDBCommand(
      "SELECT * FROM Consultation WHERE consultation_id = ?", [req.params.id]
    );
    if (rows.length === 0) {
      return res.status(404).send("Консультацію не знайдено");
    }
    const clients = await runDBCommand("SELECT client_id, full_name FROM Client ORDER BY full_name");
    const specialists = await runDBCommand("SELECT specialist_id, full_name FROM Specialist ORDER BY full_name");
    const services = await runDBCommand(
      "SELECT service_id, service_name, format, price FROM ServiceType ORDER BY service_name"
    );
    res.render("edit_consultation", {
      consultation: rows[0],
      dateValue: toInputDateTime(rows[0].consultation_date),
      clients,
      specialists,
      services,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Оновлення консультації (запит PUT)
exports.updateConsultation = async (req, res) => {
  try {
    const {
      client_id, specialist_id, service_id, consultation_date, status,
      meeting_place, agreed_price, cancel_reason, notes,
    } = req.body;
    const reason = status === "Скасована" ? String(cancel_reason || "").trim() : null;
    if (status === "Скасована" && !reason) {
      return res.status(400).json({ error: cancellationReasonMessage });
    }

    await runDBCommand(
      `UPDATE Consultation
       SET client_id = ?, specialist_id = ?, service_id = ?, consultation_date = ?, status = ?,
           meeting_place = ?, agreed_price = ?, cancel_reason = ?, notes = ?
       WHERE consultation_id = ?`,
      [
        client_id, specialist_id, service_id || null, consultation_date.replace("T", " "),
        status, meeting_place || null, agreed_price, reason, notes || null, req.params.id,
      ]
    );
    res.json({ redirect: "/consultations" });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ error: duplicateConsultationMessage });
    }
    if (err.code === "ER_CHECK_CONSTRAINT_VIOLATED") {
      return res.status(400).json({ error: invalidConsultationMessage });
    }
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// Видалення консультації (запит DELETE)
exports.deleteConsultation = async (req, res) => {
  try {
    await runDBCommand("DELETE FROM Consultation WHERE consultation_id = ?", [req.params.id]);
    res.json({ redirect: "/consultations" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};