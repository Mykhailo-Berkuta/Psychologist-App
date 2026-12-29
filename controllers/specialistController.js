const { runDBCommand } = require("../db/connection");
const { transaction, isBusinessError, fail, id } = require("../services/businessRules");
const { checkDeactivation } = require("../services/bookingService");
const { syncRemindersForSpecialist } = require("../services/reminderService");
const { serverError } = require("../utils/respond");

const allowedStatuses = ["Працює", "У відпустці", "Не працює"];
const invalidExperienceMessage = "Стаж має бути цілим числом не менше 0";
const invalidStatusMessage = "Оберіть допустимий статус психолога";
const invalidDataMessage = "Дані порушують обмеження бази даних";
const referencedSpecialistMessage =
  "Неможливо видалити психолога: у нього є консультації. Змініть статус на «Не працює».";

function validateSpecialist(experienceYears, status) {
  const experience = Number(experienceYears);
  if (
    (typeof experienceYears !== "string" && typeof experienceYears !== "number") ||
    String(experienceYears).trim() === "" ||
    !Number.isInteger(experience) ||
    experience < 0
  ) {
    return invalidExperienceMessage;
  }
  if (!allowedStatuses.includes(status)) {
    return invalidStatusMessage;
  }
  return null;
}

// Список психологів із кількістю консультацій
exports.getSpecialists = async (req, res, next) => {
  try {
    const specialists = await runDBCommand(`
      SELECT s.specialist_id, s.full_name, s.specialization, s.education,
             s.experience_years, s.phone, s.email, s.status,
             COUNT(c.consultation_id) AS consultation_count
      FROM Specialist s
      LEFT JOIN Consultation c ON c.specialist_id = s.specialist_id
      GROUP BY s.specialist_id, s.full_name, s.specialization, s.education,
               s.experience_years, s.phone, s.email, s.status
      ORDER BY s.full_name
    `);
    res.render("specialists", { specialists });
  } catch (err) {
    return next(err);
  }
};

// Форма додавання психолога
exports.showAddForm = (req, res) => {
  res.render("add_specialist");
};

// Додавання психолога
exports.addSpecialist = async (req, res, next) => {
  try {
    const {
      full_name, specialization, education, experience_years, phone, email, status,
    } = req.body;
    const validationError = validateSpecialist(experience_years, status);
    if (validationError) {
      return res.status(400).send(validationError);
    }

    await runDBCommand(
      `INSERT INTO Specialist
         (full_name, specialization, education, experience_years, phone, email, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [full_name, specialization, education, Number(experience_years), phone, email || null, status]
    );
    res.redirect("/specialists");
  } catch (err) {
    if (err.code === "ER_CHECK_CONSTRAINT_VIOLATED") {
      return res.status(400).send(invalidDataMessage);
    }
    return next(err);
  }
};

// Форма редагування психолога
exports.showEditForm = async (req, res, next) => {
  try {
    const specialists = await runDBCommand(
      "SELECT * FROM Specialist WHERE specialist_id = ?", [req.params.id]
    );
    if (specialists.length === 0) {
      return res.status(404).send("Психолога не знайдено");
    }
    res.render("edit_specialist", { specialist: specialists[0] });
  } catch (err) {
    return next(err);
  }
};

// Оновлення психолога
exports.updateSpecialist = async (req, res) => {
  try {
    const {
      full_name, specialization, education, experience_years, phone, email, status,
    } = req.body;
    const validationError = validateSpecialist(experience_years, status);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    await transaction(async (conn) => {
      const existingSpecialists = await conn.query(
        "SELECT full_name,status FROM Specialist WHERE specialist_id = ? FOR UPDATE",
        [id(req.params.id, "Психолог")]
      );
      if (!existingSpecialists.length) fail(404, "Психолога не знайдено");
      if (status !== "Працює" && existingSpecialists[0].status !== status) {
        await checkDeactivation(conn, "specialist_id", id(req.params.id, "Психолог"));
      }
      await conn.query(
        `UPDATE Specialist
         SET full_name = ?, specialization = ?, education = ?, experience_years = ?,
             phone = ?, email = ?, status = ?
         WHERE specialist_id = ?`,
        [
          full_name, specialization, education, Number(experience_years),
          phone, email || null, status, req.params.id,
        ]
      );

      if (existingSpecialists[0] && existingSpecialists[0].full_name !== full_name) {
        await syncRemindersForSpecialist(conn, req.params.id);
      }
    });
    res.json({ redirect: "/specialists" });
  } catch (err) {
    if (err.code === "ER_CHECK_CONSTRAINT_VIOLATED") {
      return res.status(400).json({ error: invalidDataMessage });
    }
    if (isBusinessError(err)) return res.status(err.statusCode).json({error:err.message});
    serverError(res, err, "Оновлення психолога", true);
  }
};

// Видалення психолога
exports.deleteSpecialist = async (req, res) => {
  try {
    await runDBCommand("DELETE FROM Specialist WHERE specialist_id = ?", [req.params.id]);
    res.json({ redirect: "/specialists" });
  } catch (err) {
    if (err.code === "ER_ROW_IS_REFERENCED_2") {
      return res.status(409).json({ error: referencedSpecialistMessage });
    }
    serverError(res, err, "Видалення психолога", true);
  }
};
