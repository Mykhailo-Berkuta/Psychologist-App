const { runDBCommand } = require("../db/connection");
const { serverError } = require("../utils/respond");
const { isFkRestrict } = require("../db/errors");
const { isBusinessError, id, transaction, fail } = require("../services/businessRules");
const duplicateServiceMessage = "Послуга з такою назвою та форматом уже існує";
const {
  validateRequiredText,
  validateOptionalText,
  validateEnum,
  validateNumber,
} = require("../utils/validation");

function validateServiceInput(body) {
  body = body || {};
  return validateRequiredText(body.service_name, "Назва послуги", 150)
    || validateEnum(body.format, ["Онлайн", "Офлайн"], "Формат")
    || validateNumber(body.duration_min, "Тривалість", 1, 480, { integer: true })
    || validateNumber(body.price, "Ціна", 0, 99999.99, { maxDecimalPlaces: 2 })
    || validateOptionalText(body.description, "Опис", 255);
}

// Список послуг
exports.getServices = async (req, res, next) => {
  try {
    const services = await runDBCommand(`
      SELECT s.*,
             (SELECT COUNT(*) FROM Consultation c WHERE c.service_id = s.service_id) AS consultation_count
      FROM ServiceType s
    `);
    res.render("services", { services });
  } catch (err) {
    return next(err);
  }
};

// Форма додавання послуги
exports.showAddForm = (req, res) => {
  res.render("add_service");
};

// Додавання послуги
exports.addService = async (req, res, next) => {
  try {
    const validationError = validateServiceInput(req.body);
    if (validationError) {
      return res.status(400).send(validationError);
    }

    const { service_name, format, duration_min, price, description } = req.body;
    await runDBCommand(
      `INSERT INTO ServiceType (service_name, format, duration_min, price, description)
       VALUES (?, ?, ?, ?, ?)`,
      [
        service_name.trim(), format, Number(duration_min), Number(price),
        description && description.trim() ? description.trim() : null,
      ]
    );
    res.redirect("/services");
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).send(duplicateServiceMessage);
    }
    return next(err);
  }
};

// Форма редагування послуги
exports.showEditForm = async (req, res, next) => {
  try {
    const services = await runDBCommand(
      "SELECT * FROM ServiceType WHERE service_id = ?", [req.params.id]
    );
    if (services.length === 0) {
      return res.status(404).send("Послугу не знайдено");
    }
    res.render("edit_service", { service: services[0] });
  } catch (err) {
    return next(err);
  }
};

// Оновлення послуги (запит PUT)
exports.updateService = async (req, res) => {
  try {
    const validationError = validateServiceInput(req.body);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    const { service_name, format, duration_min, price, description } = req.body;
    await runDBCommand(
      `UPDATE ServiceType
       SET service_name = ?, format = ?, duration_min = ?, price = ?, description = ?
       WHERE service_id = ?`,
      [
        service_name.trim(), format, Number(duration_min), Number(price),
        description && description.trim() ? description.trim() : null, req.params.id,
      ]
    );
    res.json({ redirect: "/services" });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ error: duplicateServiceMessage });
    }
    serverError(res, err, "Оновлення послуги", true);
  }
};

// Видалення послуги (запит DELETE)
exports.deleteService = async (req, res) => {
  try {
    const result = await runDBCommand("DELETE FROM ServiceType WHERE service_id = ?", [id(req.params.id, "Послуга")]);
    if (!result.affectedRows) fail(404, "Послугу не знайдено");
    res.json({ redirect: "/services" });
  } catch (err) {
    if (isFkRestrict(err)) return res.status(409).json({error:"Послуга має історію консультацій. Заархівуйте її замість видалення."});
    if (isBusinessError(err)) return res.status(err.statusCode).json({error:err.message});
    serverError(res, err, "Видалення послуги", true);
  }
};

exports.setArchive = async (req, res) => {
  try {
    const serviceId = id(req.params.id, "Послуга");
    const archived = (req.body || {}).archived;
    if (typeof archived !== "boolean") fail(400, "Оберіть стан архіву");
    await transaction(async conn => {
      const rows = await conn.query("SELECT service_id FROM ServiceType WHERE service_id=? FOR UPDATE", [serviceId]);
      if (!rows.length) fail(404,"Послугу не знайдено");
      await conn.query("UPDATE ServiceType SET is_archived=? WHERE service_id=?", [archived ? 1 : 0, serviceId]);
    });
    res.json({redirect:"/services",message:archived ? "Послугу заархівовано" : "Послугу відновлено"});
  } catch (error) {
    if (isBusinessError(error)) return res.status(error.statusCode).json({error:error.message});
    serverError(res,error,"Архів послуги",true);
  }
};
