"use strict";

const { runDBTransaction } = require("../db/connection");
const { validateOptionalText, validateRequiredText } = require("../utils/validation");

const STATUS = Object.freeze({
  PLANNED: "Запланована", CONFIRMED: "Підтверджена", COMPLETED: "Проведена",
  CANCELLED: "Скасована", RESCHEDULED: "Перенесена", NO_SHOW: "Неявка",
});
const ACTIVE = [STATUS.PLANNED, STATUS.CONFIRMED];
const OCCUPIED = [...ACTIVE, STATUS.COMPLETED, STATUS.NO_SHOW];
const ACTIVE_SQL = "('Запланована','Підтверджена')";
const OCCUPIED_SQL = "('Запланована','Підтверджена','Проведена','Неявка')";
const isActive = value => ACTIVE.includes(value);
// Pure cutoff predicate shared by reconciliation and stale booking conflicts.
function deadlineDue(consultation, net, now) {
  const price = databaseCents(consultation.agreed_price);
  return isActive(consultation.status) && consultation.start_sql <= now &&
    price > 0n && net >= 0n && net < price;
}
const DB_MONEY_MAX = 99999999n; // DECIMAL(8,2), in cents
const FORM_PRICE_MAX = 9999999n;

class BusinessError extends Error {
  constructor(statusCode, message, field = null) {
    super(message);
    this.statusCode = statusCode;
    this.field = field;
  }
}
function fail(status, message, field) { throw new BusinessError(status, message, field); }

function id(value, label, optional = false) {
  if (optional && (value == null || value === "")) return null;
  if ((typeof value !== "string" && typeof value !== "number") || !/^\d+$/.test(String(value))) {
    fail(400, 'Оберіть коректне значення для поля «' + label + '»');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2147483647) {
    fail(400, 'Оберіть коректне значення для поля «' + label + '»');
  }
  return parsed;
}

function cents(value, options = {}) {
  const { label = "Сума", min = 0n, max = DB_MONEY_MAX } = options;
  if (typeof value !== "string" && typeof value !== "number") fail(400, label + ": вкажіть суму");
  const raw = String(value).trim();
  const match = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(raw);
  if (!match) fail(400, label + ": потрібне десяткове число з не більше ніж двома знаками після крапки");
  const result = BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0"));
  if (result < min || result > max) fail(400, label + ": недопустима сума");
  return result;
}

// SQL SUM(DECIMAL) returns a signed decimal string. Never round through Number.
function databaseCents(value) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value == null ? "0" : value));
  if (!match) throw new Error("Invalid DECIMAL returned by MySQL");
  const absolute = BigInt(match[2]) * 100n + BigInt((match[3] || "").padEnd(2, "0"));
  return match[1] ? -absolute : absolute;
}
function decimal(value) {
  const abs = value < 0n ? -value : value;
  return (value < 0n ? "-" : "") + (abs / 100n).toString() + "." + (abs % 100n).toString().padStart(2, "0");
}

function optionalText(value, label, max, options = {}) {
  const error = validateOptionalText(value, label, max, options);
  if (error) fail(400, error);
  return value == null ? null : value.trim() || null;
}
function requiredText(value, label, max, options = {}) {
  const error = validateRequiredText(value, label, max, options);
  if (error) fail(400, error);
  return value.trim();
}

// DATETIME is local wall-clock time in this app; SQL NOW() is authoritative.
// Reject impossible Gregorian dates and nonexistent local-clock times (DST gaps).
function sqlDateTime(value, label = "Дата й час консультації") {
  const match = typeof value === "string" && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) fail(400, "Вкажіть коректну дату й час для поля «" + label + "»", "consultation_date");
  const [,y,m,d,h,n,s = "00"] = match;
  const local = new Date(0);
  local.setFullYear(Number(y), Number(m) - 1, Number(d));
  local.setHours(Number(h), Number(n), Number(s), 0);
  if (Number(y) < 1000 || local.getFullYear() !== Number(y) || local.getMonth() + 1 !== Number(m)
      || local.getDate() !== Number(d) || local.getHours() !== Number(h)
      || local.getMinutes() !== Number(n) || local.getSeconds() !== Number(s)) {
    fail(400, "Вкажіть коректну дату й час для поля «" + label + "»", "consultation_date");
  }
  return y + "-" + m + "-" + d + " " + h + ":" + n + ":" + s;
}
function sqlDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number(value.slice(0,4)) < 1000) {
    fail(400, "Вкажіть коректну дату оплати");
  }
  const date = new Date(value + "T00:00:00.000Z");
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) fail(400, "Вкажіть коректну дату оплати");
  return value;
}

async function transaction(callback) {
  // All reads after locks use READ COMMITTED; a pre-lock read cannot freeze
  // a repeatable-read snapshot. Only rollback-safe deadlocks/timeouts retry.
  for (let attempt = 0; ; attempt++) {
    try {
      return await runDBTransaction(callback, { isolation: "READ COMMITTED" });
    } catch (error) {
      if (!["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"].includes(error.code)) throw error;
      if (attempt === 2 || error.transactionRollbackFailed || error.transactionCommitFailed) fail(409, "Конфлікт одночасних операцій. Оновіть сторінку та повторіть.");
      await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }
}

async function dbClock(conn) {
  return (await conn.query("SELECT DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s') AS now_sql, DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today"))[0];
}
function isBusinessError(error) { return error instanceof BusinessError; }
function conflictFromDatabase(error) {
  if (error && error.code === "ER_DUP_ENTRY" && /uq_Consultation_(specialist|client)_active_slot/i.test(error.sqlMessage || error.message)) {
    return new BusinessError(409, "Клієнт або психолог уже має консультацію на цей час", "consultation_date");
  }
  if (error && error.code === "ER_DUP_ENTRY" && /uq_Consultation_rescheduled_from/i.test(error.sqlMessage || error.message)) {
    return new BusinessError(409, "Цю консультацію вже перенесено");
  }
  return null;
}

module.exports = {
  STATUS, ACTIVE_SQL, OCCUPIED_SQL, isActive, deadlineDue, DB_MONEY_MAX, FORM_PRICE_MAX,
  BusinessError, fail, id, cents, databaseCents, decimal, optionalText, requiredText,
  sqlDateTime, sqlDate, transaction, dbClock, isBusinessError, conflictFromDatabase,
};
