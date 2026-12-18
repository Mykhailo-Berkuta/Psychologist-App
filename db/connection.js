require("dotenv").config();
const mysql = require("mysql2/promise");

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  charset: "utf8mb4",
});

// Виконує SQL-запит
async function runDBCommand(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function runDBTransaction(callback) {
  const connection = await pool.getConnection();
  let transactionStarted = false;
  const conn = {
    query: async (sql, params = []) => {
      const [rows] = await connection.query(sql, params);
      return rows;
    },
  };

  try {
    await connection.beginTransaction();
    transactionStarted = true;
    const result = await callback(conn);
    await connection.commit();
    transactionStarted = false;
    return result;
  } catch (err) {
    if (transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error("Не вдалося відкотити транзакцію:", rollbackError);
      }
    }
    throw err;
  } finally {
    connection.release();
  }
}

module.exports = { runDBCommand, runDBTransaction };