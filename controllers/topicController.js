const { runDBCommand } = require("../db/connection");
const { serverError } = require("../utils/respond");
const { isFkRestrict } = require("../db/errors");
const { isBusinessError, id, transaction, fail } = require("../services/businessRules");

const duplicateTopicMessage = "Тема з такою назвою вже існує";
const suggestedCategories = [
  "Емоційний стан",
  "Стосунки",
  "Робота",
  "Саморозвиток",
  "Сім'я",
  "Життєві зміни",
];

async function getCategories() {
  const rows = await runDBCommand(
    "SELECT DISTINCT category FROM Topic WHERE category IS NOT NULL AND TRIM(category) <> '' ORDER BY category"
  );
  return [...new Set([...suggestedCategories, ...rows.map((row) => row.category)])];
}

// Список тем із кількістю консультацій
exports.getTopics = async (req, res, next) => {
  try {
    const topics = await runDBCommand(`
      SELECT t.topic_id, t.topic_name, t.category, t.description, t.is_archived,
             COUNT(ct.consultation_id) AS consultation_count
      FROM Topic t
      LEFT JOIN ConsultationTopic ct ON ct.topic_id = t.topic_id
      GROUP BY t.topic_id, t.topic_name, t.category, t.description, t.is_archived
      ORDER BY t.topic_name
    `);
    res.render("topics", { topics });
  } catch (err) {
    return next(err);
  }
};

// Форма додавання теми
exports.showAddForm = async (req, res, next) => {
  try {
    const categories = await getCategories();
    res.render("add_topic", { categories });
  } catch (err) {
    return next(err);
  }
};

// Додавання теми
exports.addTopic = async (req, res, next) => {
  try {
    const { topic_name, category, description } = req.body;
    await runDBCommand(
      `INSERT INTO Topic (topic_name, category, description)
       VALUES (?, ?, ?)`,
      [topic_name, category || null, description || null]
    );
    res.redirect("/topics");
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).send(duplicateTopicMessage);
    }
    return next(err);
  }
};

// Форма редагування теми
exports.showEditForm = async (req, res, next) => {
  try {
    const rows = await runDBCommand(
      "SELECT * FROM Topic WHERE topic_id = ?", [req.params.id]
    );
    if (rows.length === 0) {
      return res.status(404).send("Тему не знайдено");
    }
    const categories = await getCategories();
    res.render("edit_topic", { topic: rows[0], categories });
  } catch (err) {
    return next(err);
  }
};

// Оновлення теми
exports.updateTopic = async (req, res) => {
  try {
    const { topic_name, category, description } = req.body;
    await runDBCommand(
      `UPDATE Topic
       SET topic_name = ?, category = ?, description = ?
       WHERE topic_id = ?`,
      [topic_name, category || null, description || null, req.params.id]
    );
    res.json({ redirect: "/topics" });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ error: duplicateTopicMessage });
    }
    serverError(res, err, "Оновлення теми", true);
  }
};

// Видалення теми
exports.deleteTopic = async (req, res) => {
  try {
    const result = await runDBCommand("DELETE FROM Topic WHERE topic_id = ?", [id(req.params.id, "Тема")]);
    if (!result.affectedRows) fail(404, "Тему не знайдено");
    res.json({ redirect: "/topics" });
  } catch (err) {
    if (isFkRestrict(err)) return res.status(409).json({error:"Тема має історію консультацій. Заархівуйте її замість видалення."});
    if (isBusinessError(err)) return res.status(err.statusCode).json({error:err.message});
    serverError(res, err, "Видалення теми", true);
  }
};

exports.setArchive = async (req, res) => {
  try {
    const topicId = id(req.params.id, "Тема");
    const archived = (req.body || {}).archived;
    if (typeof archived !== "boolean") fail(400, "Оберіть стан архіву");
    await transaction(async conn => {
      const rows = await conn.query("SELECT topic_id FROM Topic WHERE topic_id=? FOR UPDATE", [topicId]);
      if (!rows.length) fail(404,"Тему не знайдено");
      await conn.query("UPDATE Topic SET is_archived=? WHERE topic_id=?", [archived ? 1 : 0, topicId]);
    });
    res.json({redirect:"/topics",message:archived ? "Тему заархівовано" : "Тему відновлено"});
  } catch (error) {
    if (isBusinessError(error)) return res.status(error.statusCode).json({error:error.message});
    serverError(res,error,"Архів теми",true);
  }
};
