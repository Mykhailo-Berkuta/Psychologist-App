if (process.env.PSYCHOLOGIST_SKIP_DOTENV !== "1") require("dotenv").config();
const mysql = require("mysql2/promise");
const {logError}=require("../utils/respond");

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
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

async function runDBTransaction(callback, options = {}) {
  const connection = await pool.getConnection();
  let transactionStarted = false;
  const conn = {
    query: async (sql, params = []) => {
      const [rows] = await connection.query(sql, params);
      return rows;
    },
  };

  try {
    if (options.isolation === "READ COMMITTED") {
      await connection.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    } else if (options.isolation === "REPEATABLE READ") {
      await connection.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    } else if (options.isolation != null) {
      throw new Error("Unsupported transaction isolation");
    }
    await connection.beginTransaction();
    transactionStarted = true;
    const result = await callback(conn);
    try {
      await connection.commit();
    } catch (commitError) {
      // A caller must not retry an uncertain commit.
      commitError.transactionCommitFailed = true;
      throw commitError;
    }
    transactionStarted = false;
    return result;
  } catch (err) {
    if (transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        err.transactionRollbackFailed = true;
        connection.destroy();
        logError("TRANSACTION_ROLLBACK",rollbackError);
      }
    }
    throw err;
  } finally {
    connection.release();
  }
}

module.exports = { runDBCommand, runDBTransaction, closePool: () => pool.end() };
