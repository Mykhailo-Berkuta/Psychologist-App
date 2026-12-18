const { runDBCommand } = require("../db/connection");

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
exports.getTopics = async (req, res) => {
  try {
    const topics = await runDBCommand(`
      SELECT t.topic_id, t.topic_name, t.category, t.description,
             COUNT(ct.consultation_id) AS consultation_count
      FROM Topic t
      LEFT JOIN ConsultationTopic ct ON ct.topic_id = t.topic_id
      GROUP BY t.topic_id, t.topic_name, t.category, t.description
      ORDER BY t.topic_name
    `);
    res.render("topics", { topics });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Форма додавання теми
exports.showAddForm = async (req, res) => {
  try {
    const categories = await getCategories();
    res.render("add_topic", { categories });
  } catch (err) {
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Додавання теми
exports.addTopic = async (req, res) => {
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
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
  }
};

// Форма редагування теми
exports.showEditForm = async (req, res) => {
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
    console.error(err);
    res.status(500).send("Помилка бази даних: " + err.message);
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
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

// Видалення теми
exports.deleteTopic = async (req, res) => {
  try {
    await runDBCommand("DELETE FROM Topic WHERE topic_id = ?", [req.params.id]);
    res.json({ redirect: "/topics" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};
