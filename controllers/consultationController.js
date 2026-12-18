const { runDBCommand, runDBTransaction } = require("../db/connection");
const { isFkRestrict } = require("../db/errors");
const cancellationReasonMessage = "Вкажіть причину скасування консультації";
const duplicateConsultationMessage = "У цього психолога вже є консультація на цей час";
const invalidConsultationMessage = "Дані порушують обмеження бази даних";

// Перетворює дату й час з БД у формат РРРР-ММ-ДДTГГ:ХХ для поля <input type="datetime-local">
function toInputDateTime(d) {
  if (!d) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function normalizeTopicIds(topicIds) {
  const values = Array.isArray(topicIds) ? topicIds : topicIds == null ? [] : [topicIds];
  return [...new Set(values.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
}

async function insertConsultationTopics(conn, consultationId, topicIds) {
  for (const topicId of topicIds) {
    await conn.query(
      "INSERT INTO ConsultationTopic (consultation_id, topic_id) VALUES (?, ?)",
      [consultationId, topicId]
    );
  }
}

// Список консультацій із клієнтами, психологами та послугами
exports.getConsultations = async (req, res) => {
  try {
    const consultations = await runDBCommand(`
      SELECT c.consultation_id, cl.full_name AS client_name, sp.full_name AS specialist_name,
             st.service_name, st.format, c.agreed_price, c.consultation_date,
             DATE_ADD(c.consultation_date, INTERVAL st.duration_min MINUTE) AS end_time,
             c.status,
             c.meeting_place, c.cancel_reason, c.notes,
             COALESCE(pt.paid_amount, 0.00) AS paid_amount,
             c.agreed_price - COALESCE(pt.paid_amount, 0.00) AS balance,
             topic_list.topic_names,
             (SELECT COUNT(*) FROM Reminder r WHERE r.consultation_id = c.consultation_id) AS reminder_count,
             (SELECT COUNT(*) FROM ConsultationTopic ct WHERE ct.consultation_id = c.consultation_id) AS topic_count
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
      LEFT JOIN (
        SELECT ct.consultation_id,
               GROUP_CONCAT(t.topic_name ORDER BY t.topic_name SEPARATOR ', ') AS topic_names
        FROM ConsultationTopic ct
        JOIN Topic t ON t.topic_id = ct.topic_id
        GROUP BY ct.consultation_id
      ) topic_list ON topic_list.consultation_id = c.consultation_id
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
    const topics = await runDBCommand(
      "SELECT topic_id, topic_name, category FROM Topic ORDER BY category, topic_name"
    );
    res.render("add_consultation", { clients, specialists, services, topics });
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
    const topicIds = normalizeTopicIds(req.body.topic_ids);
    const reason = status === "Скасована" ? String(cancel_reason || "").trim() : null;
    if (status === "Скасована" && !reason) {
      return res.status(400).send(cancellationReasonMessage);
    }

    await runDBTransaction(async (conn) => {
      const result = await conn.query(
        `INSERT INTO Consultation
           (client_id, specialist_id, service_id, consultation_date, status, meeting_place, agreed_price, cancel_reason, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          client_id, specialist_id, service_id || null, consultation_date.replace("T", " "),
          status, meeting_place || null, agreed_price, reason, notes || null,
        ]
      );
      await insertConsultationTopics(conn, result.insertId, topicIds);
    });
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
    const topicRows = await runDBCommand(
      "SELECT topic_id FROM ConsultationTopic WHERE consultation_id = ?",
      [req.params.id]
    );
    const topics = await runDBCommand(
      "SELECT topic_id, topic_name, category FROM Topic ORDER BY category, topic_name"
    );
    res.render("edit_consultation", {
      consultation: rows[0],
      dateValue: toInputDateTime(rows[0].consultation_date),
      clients,
      specialists,
      services,
      topics,
      selectedTopicIds: topicRows.map((row) => Number(row.topic_id)),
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
    const topicIds = normalizeTopicIds(req.body.topic_ids);
    const reason = status === "Скасована" ? String(cancel_reason || "").trim() : null;
    if (status === "Скасована" && !reason) {
      return res.status(400).json({ error: cancellationReasonMessage });
    }

    await runDBTransaction(async (conn) => {
      await conn.query(
        `UPDATE Consultation
         SET client_id = ?, specialist_id = ?, service_id = ?, consultation_date = ?, status = ?,
             meeting_place = ?, agreed_price = ?, cancel_reason = ?, notes = ?
         WHERE consultation_id = ?`,
        [
          client_id, specialist_id, service_id || null, consultation_date.replace("T", " "),
          status, meeting_place || null, agreed_price, reason, notes || null, req.params.id,
        ]
      );
      await conn.query(
        "DELETE FROM ConsultationTopic WHERE consultation_id = ?",
        [req.params.id]
      );
      await insertConsultationTopics(conn, req.params.id, topicIds);
    });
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
    if (isFkRestrict(err)) {
      try {
        const rows = await runDBCommand(
          "SELECT COUNT(*) AS payment_count FROM Payment WHERE consultation_id = ?",
          [req.params.id]
        );
        return res.status(409).json({
          error: `Неможливо видалити консультацію: до неї прив'язано оплати (${rows[0].payment_count}). Спочатку видаліть оплати або змініть статус консультації на «Скасована».`,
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