"use strict";

// Explicit, resumable migration. Does NOT load .env or create/drop a database.
const { parseArgs } = require("node:util");
const { createHash } = require("node:crypto");

const STATUS_OLD = "status IN ('Запланована', 'Проведена', 'Скасована', 'Перенесена')";
const STATUS_NEW = "status IN ('Запланована', 'Підтверджена', 'Проведена', 'Скасована', 'Перенесена', 'Неявка')";
const OCCUPIED = "('Запланована', 'Підтверджена', 'Проведена', 'Неявка')";
const SLOT_OLD = "CASE WHEN status IN ('Запланована', 'Проведена') THEN consultation_date ELSE NULL END";
const SLOT_NEW = "CASE WHEN status IN " + OCCUPIED + " THEN consultation_date ELSE NULL END";
const SLOT_DEFINITION = "DATETIME GENERATED ALWAYS AS (" + SLOT_NEW + ") STORED COMMENT 'Зайнятий початок консультації; для скасованих і перенесених він NULL.'";

const COLUMNS = [
  ["Consultation", "agreed_duration_min", "INT DEFAULT NULL COMMENT 'Тривалість конкретної консультації, незалежна від поточної послуги.'", "int", true, null],
  ["Consultation", "agreed_duration_is_estimated", "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1: оцінка зі старих даних під час міграції; 0: збережена під час запису.'", "tinyint", false, "0"],
  ["Consultation", "rescheduled_from_id", "INT", "int", true, null],
  ["Consultation", "reschedule_reason", "VARCHAR(255)", "varchar(255)", true, null],
  ["Payment", "origin_consultation_id", "INT COMMENT 'Консультація на момент реєстрації платежу; NULL для невідомих старих записів.'", "int", true, null],
  ["ServiceType", "is_archived", "TINYINT(1) NOT NULL DEFAULT 0", "tinyint", false, "0"],
  ["Topic", "is_archived", "TINYINT(1) NOT NULL DEFAULT 0", "tinyint", false, "0"],
];

const CHECKS = [
  ["Consultation", "chk_consultation_agreed_duration", "agreed_duration_min IS NOT NULL AND agreed_duration_min > 0"],
  ["Consultation", "chk_consultation_duration_estimated", "agreed_duration_is_estimated IN (0, 1)"],
  ["Consultation", "chk_consultation_reschedule_reason", "reschedule_reason IS NULL OR TRIM(reschedule_reason) <> ''"],
  ["ServiceType", "chk_service_type_format", "format IN ('Онлайн', 'Офлайн')"],
  ["ServiceType", "chk_service_type_archived", "is_archived IN (0, 1)"],
  ["Topic", "chk_topic_archived", "is_archived IN (0, 1)"],
];

const INDEXES = [
  ["Consultation", "uq_Consultation_client_active_slot", ["client_id", "active_slot"], true],
  ["Consultation", "uq_Consultation_rescheduled_from", ["rescheduled_from_id"], true],
  ["Consultation", "idx_Consultation_specialist_date", ["specialist_id", "consultation_date"], false],
  ["Consultation", "idx_Consultation_client_date", ["client_id", "consultation_date"], false],
];

const NEW_FKS = [
  ["Consultation", "fk_Consultation_rescheduled_from", "rescheduled_from_id", "Consultation", "consultation_id", "RESTRICT"],
  ["Payment", "fk_Payment_origin_consultation", "origin_consultation_id", "Consultation", "consultation_id", "RESTRICT"],
];

const REPLACE_FKS = [
  ["Consultation", "fk_Consultation_ServiceType", "fk_Consultation_ServiceType_history", "service_id", "ServiceType", "service_id", "SET NULL"],
  ["ConsultationTopic", "fk_ConsultationTopic_Topic", "fk_ConsultationTopic_Topic_history", "topic_id", "Topic", "topic_id", "CASCADE"],
];

const TRIGGERS = [
  ["Consultation", "trg_Consultation_duration_before_insert",
    "SET NEW.agreed_duration_min = COALESCE(NEW.agreed_duration_min, (SELECT duration_min FROM ServiceType WHERE service_id = NEW.service_id), 60)"],
  ["Payment", "trg_Payment_origin_before_insert",
    "SET NEW.origin_consultation_id = COALESCE(NEW.origin_consultation_id, NEW.consultation_id)"],
];

const BASE_COLUMNS = {
  Client: ["client_id", "full_name", "birth_date", "gender", "phone", "email", "contact_source", "contact_method", "registration_date", "status"],
  Specialist: ["specialist_id", "full_name", "specialization", "education", "experience_years", "phone", "email", "status"],
  ServiceType: ["service_id", "service_name", "format", "duration_min", "price", "description"],
  Consultation: ["consultation_id", "client_id", "specialist_id", "service_id", "consultation_date", "status", "meeting_place", "agreed_price", "cancel_reason", "notes", "active_slot"],
  Payment: ["payment_id", "consultation_id", "payment_date", "amount", "payment_method", "payment_type", "receipt_number"],
  Topic: ["topic_id", "topic_name", "category", "description"],
  ConsultationTopic: ["consultation_id", "topic_id"],
  Reminder: ["reminder_id", "consultation_id", "reminder_type", "channel", "sent_time", "delivery_status", "message_text"],
};

// Reject an unrelated/custom baseline instead of silently claiming it migrated.
const BASE_INDEXES = Object.entries(BASE_COLUMNS).map(([table, columns]) =>
  [table, "PRIMARY", table === "ConsultationTopic" ? columns : [columns[0]], true]);
BASE_INDEXES.push(
  ["ServiceType", "uq_ServiceType_name_format", ["service_name", "format"], true],
  ["Topic", "topic_name", ["topic_name"], true],
  ["Payment", "receipt_number", ["receipt_number"], true],
  ["Consultation", "idx_Consultation_consultation_date", ["consultation_date"], false],
  ["Payment", "idx_Payment_payment_date", ["payment_date"], false],
  ["Reminder", "idx_Reminder_delivery_status_sent_time", ["delivery_status", "sent_time"], false],
);
const BASE_FKS = [
  ["Consultation", "fk_Consultation_Client", "client_id", "Client", "client_id", "RESTRICT"],
  ["Consultation", "fk_Consultation_Specialist", "specialist_id", "Specialist", "specialist_id", "RESTRICT"],
  ["Payment", "fk_Payment_Consultation", "consultation_id", "Consultation", "consultation_id", "RESTRICT"],
  ["Reminder", "fk_Reminder_Consultation", "consultation_id", "Consultation", "consultation_id", "CASCADE"],
  ["ConsultationTopic", "fk_ConsultationTopic_Consultation", "consultation_id", "Consultation", "consultation_id", "CASCADE"],
];
const BASE_CHECKS = [
  ["Client", "chk_client_gender", "gender IS NULL OR gender IN ('Жінка', 'Чоловік', 'Інше')"],
  ["Client", "chk_client_contact_method", "contact_method IN ('Телефон', 'Telegram', 'Email')"],
  ["Client", "chk_client_status", "status IN ('Активний', 'На паузі', 'Завершив терапію')"],
  ["Specialist", "chk_specialist_experience", "experience_years >= 0"],
  ["Specialist", "chk_specialist_status", "status IN ('Працює', 'У відпустці', 'Не працює')"],
  ["ServiceType", "chk_service_type_duration", "duration_min > 0"],
  ["ServiceType", "chk_service_type_price", "price >= 0"],
  ["Consultation", "chk_consultation_agreed_price", "agreed_price >= 0"],
  ["Consultation", "chk_consultation_cancel_reason", "status <> 'Скасована' OR (cancel_reason IS NOT NULL AND TRIM(cancel_reason) <> '')"],
  ["Payment", "chk_payment_amount", "amount > 0"],
  ["Payment", "chk_payment_method", "payment_method IN ('Готівка', 'Картка', 'Переказ')"],
  ["Payment", "chk_payment_type", "payment_type IN ('Передоплата', 'Оплата', 'Повернення')"],
  ["Reminder", "chk_reminder_type", "reminder_type IN ('За добу', 'За годину')"],
  ["Reminder", "chk_reminder_channel", "channel IN ('SMS', 'Telegram', 'Email')"],
  ["Reminder", "chk_reminder_delivery_status", "delivery_status IN ('Очікує', 'Надіслано', 'Помилка')"],
];

const key = (table, name) => (table + "." + name).toLowerCase();
const same = (left, right) => String(left).toLowerCase() === String(right).toLowerCase();
// CHECK_CLAUSE and GENERATION_EXPRESSION in MySQL 8.0.46 can expose
// escaped byte-oriented literals (e.g. _utf8mb4\\'...\\') rather than the
// actual SQL text. SHOW CREATE TABLE provides the correct Unicode DDL.
// Normalize casing/quoting/whitespace outside string literals, preserve
// literal contents and boolean precedence; do not strip arbitrary parentheses.
function sqlTokens(value) {
  const input = String(value || "");
  const pattern = /\s+|'(?:''|[^'])*'|\x60[^\x60]+\x60|[A-Za-z_][A-Za-z_0-9]*|\d+(?:\.\d+)?|>=|<=|<>|!=|[(),.=><+-]/gy;
  const tokens = [];
  let at = 0;
  while (at < input.length) {
    pattern.lastIndex = at;
    const match = pattern.exec(input);
    requireCondition(match, "Unexpected SQL token in schema metadata");
    const token = match[0];
    at = pattern.lastIndex;
    if (/^\s+$/.test(token)) continue;
    // Ignore only a separate charset introducer immediately before a string.
    // A similarly named substring within a string or identifier is not syntax.
    if (/^_utf8(?:mb[34])?$/i.test(token) && /^\s*'/.test(input.slice(at))) continue;
    tokens.push(token.startsWith("'") ? token : token.replace(/^\x60|\x60$/g, "").toLowerCase());
  }
  return tokens;
}

function outerGroup(tokens) {
  let result = tokens;
  while (result[0] === "(" && result[result.length - 1] === ")") {
    let depth = 0;
    let closesAtEnd = true;
    for (let i = 0; i < result.length; i++) {
      if (result[i] === "(") depth++;
      if (result[i] === ")") depth--;
      if (depth === 0 && i < result.length - 1) { closesAtEnd = false; break; }
    }
    if (!closesAtEnd) break;
    result = result.slice(1, -1);
  }
  return result;
}

function booleanTree(tokens) {
  const fragment = outerGroup(tokens);
  for (const operator of ["or", "and"]) {
    let depth = 0;
    let start = 0;
    const groups = [];
    fragment.forEach((token, i) => {
      if (token === "(") depth++;
      if (token === ")") depth--;
      if (depth === 0 && token === operator) {
        groups.push(fragment.slice(start, i));
        start = i + 1;
      }
    });
    if (groups.length) {
      groups.push(fragment.slice(start));
      return [operator, ...groups.map(booleanTree)];
    }
  }
  return ["atom", fragment];
}
const equalTree = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sameCheck = (a, b) => equalTree(booleanTree(sqlTokens(a)), booleanTree(sqlTokens(b)));
function slotTree(value) {
  const tokens = outerGroup(sqlTokens(value));
  const thenIndex = tokens.indexOf("then");
  requireCondition(tokens[0] === "case" && tokens[1] === "when" && thenIndex > 2, "Unexpected generated slot CASE expression");
  return [booleanTree(tokens.slice(2, thenIndex)), tokens.slice(thenIndex)];
}
function sameSlot(a, b) { return equalTree(slotTree(a), slotTree(b)); }
const ident = name => "\x60" + name.replace(/\x60/g, "\x60\x60") + "\x60";

async function rows(connection, sql, parameters = []) {
  const [result] = await connection.query(sql, parameters);
  return result;
}

async function metadata(connection) {
  const tables = await rows(connection,
    "SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'");
  const columns = await rows(connection,
    "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()");
  const checks = await rows(connection,
    "SELECT TABLE_NAME, CONSTRAINT_NAME, ENFORCED FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND CONSTRAINT_TYPE='CHECK'");
  const createStatements = new Map();
  for (const table of tables) {
    if (!Object.keys(BASE_COLUMNS).some(name => same(name, table.TABLE_NAME))) continue;
    const create = (await rows(connection, "SHOW CREATE TABLE " + ident(table.TABLE_NAME)))[0];
    createStatements.set(table.TABLE_NAME.toLowerCase(), create["Create Table"]);
  }
  const indexes = await rows(connection,
    "SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, NON_UNIQUE, SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() ORDER BY SEQ_IN_INDEX");
  const fks = await rows(connection,
    "SELECT k.TABLE_NAME, k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.DELETE_RULE, r.UPDATE_RULE FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME AND r.TABLE_NAME=k.TABLE_NAME WHERE k.TABLE_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL");
  const triggers = await rows(connection,
    "SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()");
  const indexMap = new Map();
  for (const index of indexes) {
    const k = key(index.TABLE_NAME, index.INDEX_NAME);
    if (!indexMap.has(k)) indexMap.set(k, []);
    indexMap.get(k).push(index);
  }
  const fkMap = new Map();
  for (const fk of fks) {
    const k = key(fk.TABLE_NAME, fk.CONSTRAINT_NAME);
    if (!fkMap.has(k)) fkMap.set(k, []);
    fkMap.get(k).push(fk);
  }
  return {
    tables: new Map(tables.map(t => [t.TABLE_NAME.toLowerCase(), t.ENGINE])),
    createStatements,
    columns: new Map(columns.map(c => [key(c.TABLE_NAME, c.COLUMN_NAME), c])),
    checks: new Map(checks.map(c => [key(c.TABLE_NAME, c.CONSTRAINT_NAME), c])),
    indexes: indexMap,
    fks: fkMap,
    triggers: new Map(triggers.map(t => [t.TRIGGER_NAME.toLowerCase(), t])),
  };
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function hasColumn(state, table, column) {
  return state.columns.has(key(table, column));
}

function validateCheck(state, table, name, expression, required = false) {
  const actual = state.checks.get(key(table, name));
  if (!actual) {
    requireCondition(!required, "Missing CHECK: " + table + "." + name);
    return false;
  }
  const ddl = state.createStatements.get(table.toLowerCase()) || "";
  const prefix = "CONSTRAINT " + ident(name) + " CHECK ";
  const line = ddl.split(/\r?\n/).map(s => s.trim()).find(s => s.toLowerCase().startsWith(prefix.toLowerCase()));
  requireCondition(line, "Cannot verify CHECK definition: " + table + "." + name);
  const definition = line.slice(prefix.length).replace(/,\s*$/, "");
  requireCondition(actual.ENFORCED === "YES" && sameCheck(definition, expression),
    "Unexpected or disabled CHECK: " + table + "." + name);
  return true;
}

function validateIndex(state, table, name, columns, unique, required = false) {
  const actual = state.indexes.get(key(table, name));
  if (!actual) {
    requireCondition(!required, "Missing index: " + table + "." + name);
    return false;
  }
  requireCondition(actual.length === columns.length && actual.every((index, i) =>
    same(index.COLUMN_NAME, columns[i]) && Number(index.NON_UNIQUE) === (unique ? 0 : 1)),
  "Unexpected index: " + table + "." + name);
  return true;
}

function validateFk(state, database, table, name, column, refTable, refColumn, deleteRule, required = false) {
  const actual = state.fks.get(key(table, name));
  if (!actual) {
    requireCondition(!required, "Missing foreign key: " + table + "." + name);
    return false;
  }
  const fk = actual[0];
  const equivalent = (expected, observed) => expected === observed || (expected === "RESTRICT" && observed === "NO ACTION");
  requireCondition(actual.length === 1 && same(fk.COLUMN_NAME, column) &&
    same(fk.REFERENCED_TABLE_SCHEMA, database) && same(fk.REFERENCED_TABLE_NAME, refTable) &&
    same(fk.REFERENCED_COLUMN_NAME, refColumn) && equivalent(deleteRule, fk.DELETE_RULE) &&
    equivalent("RESTRICT", fk.UPDATE_RULE),
  "Unexpected foreign key: " + table + "." + name);
  return true;
}

function validateShape(state, database, requireComplete = false) {
  for (const [table, columns] of Object.entries(BASE_COLUMNS)) {
    requireCondition(state.tables.get(table.toLowerCase()) === "InnoDB", "Missing InnoDB base table: " + table);
    for (const column of columns) requireCondition(hasColumn(state, table, column), "Missing base column: " + table + "." + column);
  }
  for (const index of BASE_INDEXES) validateIndex(state, ...index, true);
  for (const fk of BASE_FKS) validateFk(state, database, ...fk, true);
  for (const check of BASE_CHECKS) validateCheck(state, ...check, true);
  for (const [table, column, definition, type, nullable, defaultValue] of COLUMNS) {
    const actual = state.columns.get(key(table, column));
    if (!actual) {
      requireCondition(!requireComplete, "Missing migration column: " + table + "." + column);
      continue;
    }
    const actualType = actual.COLUMN_TYPE.toLowerCase();
    const matchesType = type === "varchar(255)" ? actualType === type :
      actualType.replace(/\(\d+\)$/, "") === type;
    requireCondition(matchesType && actual.IS_NULLABLE === (nullable ? "YES" : "NO") &&
      actual.COLUMN_DEFAULT === defaultValue && !String(actual.EXTRA).includes("GENERATED"),
    "Unexpected definition: " + table + "." + column);
  }
  const newStatus = validateCheck(state, "Consultation", "chk_consultation_status_v2", STATUS_NEW, requireComplete);
  const oldStatus = validateCheck(state, "Consultation", "chk_consultation_status", STATUS_OLD);
  requireCondition(newStatus !== oldStatus, "Expected exactly one old/new Consultation status CHECK");
  const slot = state.columns.get(key("Consultation", "active_slot"));
  const slotLine = (state.createStatements.get("consultation") || "").split(/\r?\n/)
    .find(line => line.trim().toLowerCase().startsWith(ident("active_slot") + " "));
  const slotExpression = slotLine && /GENERATED ALWAYS AS\s+(\(.*\))\s+STORED(?:\s+COMMENT.*)?[,]?\s*$/i.exec(slotLine);
  requireCondition(slot.COLUMN_TYPE === "datetime" && slot.EXTRA.includes("STORED GENERATED") &&
    slotExpression && sameSlot(slotExpression[1], newStatus ? SLOT_NEW : SLOT_OLD),
  "Unexpected active_slot expression; do not overwrite unknown schema");
  validateIndex(state, "Consultation", "uq_Consultation_specialist_active_slot", ["specialist_id", "active_slot"], true, true);
  for (const check of CHECKS) validateCheck(state, ...check, requireComplete);
  for (const index of INDEXES) validateIndex(state, ...index, requireComplete);
  for (const fk of NEW_FKS) validateFk(state, database, ...fk, requireComplete);
  for (const [table, oldName, newName, column, refTable, refColumn, oldRule] of REPLACE_FKS) {
    const oldPresent = validateFk(state, database, table, oldName, column, refTable, refColumn, oldRule);
    const newPresent = validateFk(state, database, table, newName, column, refTable, refColumn, "RESTRICT", requireComplete);
    requireCondition(oldPresent || newPresent, "Missing old/new foreign key: " + table + "." + column);
    requireCondition(!requireComplete || !oldPresent, "Old foreign key still present: " + table + "." + oldName);
  }
  for (const [table, name, action] of TRIGGERS) {
    const actual = state.triggers.get(name.toLowerCase());
    if (!actual) {
      requireCondition(!requireComplete, "Missing trigger: " + name);
      continue;
    }
    requireCondition(same(actual.EVENT_OBJECT_TABLE, table) && actual.ACTION_TIMING === "BEFORE" &&
      actual.EVENT_MANIPULATION === "INSERT" && equalTree(sqlTokens(actual.ACTION_STATEMENT), sqlTokens(action)),
    "Unexpected trigger: " + name);
  }
}

async function diagnostics(connection, state) {
  const result = {};
  const count = async (label, sql) => { result[label] = Number((await rows(connection, sql))[0].n); };
  const occupied = alias => alias + ".status IN " + OCCUPIED;
  const hasDuration = hasColumn(state, "Consultation", "agreed_duration_min");
  const duration = (c, service) => "COALESCE(" + (hasDuration ? c + ".agreed_duration_min," : "") + service + ".duration_min,60)";
  const missingDuration = hasDuration ? " AND c.agreed_duration_min IS NULL" : "";

  await count("service_format_invalid", "SELECT COUNT(*) n FROM ServiceType WHERE format NOT IN ('Онлайн','Офлайн') OR format IS NULL");
  await count("service_duration_nonpositive", "SELECT COUNT(*) n FROM ServiceType WHERE duration_min <= 0 OR duration_min IS NULL");
  await count("service_duration_over_480_warning", "SELECT COUNT(*) n FROM ServiceType WHERE duration_min > 480");
  await count("duration_to_estimate_from_current_service", "SELECT COUNT(*) n FROM Consultation c JOIN ServiceType s ON s.service_id=c.service_id WHERE 1=1" + missingDuration);
  await count("duration_to_estimate_fallback_60", "SELECT COUNT(*) n FROM Consultation c LEFT JOIN ServiceType s ON s.service_id=c.service_id WHERE s.service_id IS NULL" + missingDuration);
  if (hasDuration) {
    await count("snapshot_nonpositive", "SELECT COUNT(*) n FROM Consultation WHERE agreed_duration_min <= 0");
    await count("snapshot_over_480_warning", "SELECT COUNT(*) n FROM Consultation WHERE agreed_duration_min > 480");
  }
  for (const [table, column, label] of [
    ["Consultation", "agreed_duration_is_estimated", "invalid_estimated_flag"],
    ["ServiceType", "is_archived", "invalid_service_archive_flag"],
    ["Topic", "is_archived", "invalid_topic_archive_flag"],
  ]) {
    if (hasColumn(state, table, column)) {
      await count(label, "SELECT COUNT(*) n FROM " + ident(table) + " WHERE " + ident(column) + " NOT IN (0,1)");
    }
  }
  await count("invalid_status", "SELECT COUNT(*) n FROM Consultation WHERE NOT (" + STATUS_NEW + ")");
  for (const owner of ["specialist", "client"]) {
    const column = owner + "_id";
    await count(owner + "_duplicate_start_groups",
      "SELECT COUNT(*) n FROM (SELECT " + column + ",consultation_date FROM Consultation WHERE status IN " + OCCUPIED +
      " GROUP BY " + column + ",consultation_date HAVING COUNT(*)>1) conflicts");
    await count(owner + "_overlap_pairs_warning", "SELECT COUNT(*) n FROM Consultation a JOIN Consultation b ON a.consultation_id<b.consultation_id AND a." + column + "=b." + column +
      " LEFT JOIN ServiceType sa ON sa.service_id=a.service_id LEFT JOIN ServiceType sb ON sb.service_id=b.service_id WHERE " +
      occupied("a") + " AND " + occupied("b") +
      " AND a.consultation_date<DATE_ADD(b.consultation_date, INTERVAL " + duration("b", "sb") + " MINUTE)" +
      " AND b.consultation_date<DATE_ADD(a.consultation_date, INTERVAL " + duration("a", "sa") + " MINUTE)");
  }
  const balances = " FROM Consultation c LEFT JOIN (SELECT consultation_id,SUM(CASE WHEN payment_type='Повернення' THEN -amount ELSE amount END) AS net_paid FROM Payment GROUP BY consultation_id) p ON p.consultation_id=c.consultation_id ";
  await count("completed_not_fully_paid_warning", "SELECT COUNT(*) n" + balances + "WHERE c.status='Проведена' AND COALESCE(p.net_paid,0)<>c.agreed_price");
  await count("invalid_net_balance_warning", "SELECT COUNT(*) n" + balances + "WHERE COALESCE(p.net_paid,0)<0 OR COALESCE(p.net_paid,0)>c.agreed_price");
  await count("cancelled_with_unreturned_payment_warning", "SELECT COUNT(*) n" + balances + "WHERE c.status='Скасована' AND COALESCE(p.net_paid,0)>0");
  if (hasColumn(state, "Consultation", "rescheduled_from_id")) {
    await count("reschedule_duplicate_source_groups", "SELECT COUNT(*) n FROM (SELECT rescheduled_from_id FROM Consultation WHERE rescheduled_from_id IS NOT NULL GROUP BY rescheduled_from_id HAVING COUNT(*)>1) conflicts");
    await count("reschedule_invalid_source", "SELECT COUNT(*) n FROM Consultation c LEFT JOIN Consultation p ON p.consultation_id=c.rescheduled_from_id WHERE c.rescheduled_from_id IS NOT NULL AND (p.consultation_id IS NULL OR c.consultation_id=c.rescheduled_from_id)");
    await count("rescheduled_without_successor_warning", "SELECT COUNT(*) n FROM Consultation c WHERE c.status='Перенесена' AND NOT EXISTS (SELECT 1 FROM Consultation child WHERE child.rescheduled_from_id=c.consultation_id)");
  } else {
    await count("rescheduled_without_successor_warning", "SELECT COUNT(*) n FROM Consultation WHERE status='Перенесена'");
  }
  if (hasColumn(state, "Consultation", "reschedule_reason")) {
    await count("empty_reschedule_reason", "SELECT COUNT(*) n FROM Consultation WHERE reschedule_reason IS NOT NULL AND TRIM(reschedule_reason)=''");
    await count("rescheduled_without_reason_warning", "SELECT COUNT(*) n FROM Consultation WHERE status='Перенесена' AND reschedule_reason IS NULL");
  } else {
    await count("rescheduled_without_reason_warning", "SELECT COUNT(*) n FROM Consultation WHERE status='Перенесена'");
  }
  if (hasColumn(state, "Payment", "origin_consultation_id")) {
    await count("invalid_payment_origin", "SELECT COUNT(*) n FROM Payment p LEFT JOIN Consultation c ON c.consultation_id=p.origin_consultation_id WHERE p.origin_consultation_id IS NOT NULL AND c.consultation_id IS NULL");
    await count("payment_origin_unknown_warning", "SELECT COUNT(*) n FROM Payment WHERE origin_consultation_id IS NULL");
  } else {
    await count("payment_origin_unknown_warning", "SELECT COUNT(*) n FROM Payment");
  }
  return result;
}

function blockers(report) {
  return Object.entries(report).filter(([name, value]) => value > 0 &&
    !name.endsWith("_warning") && !name.startsWith("duration_to_estimate_"));
}

async function apply(connection, database, state) {
  async function change(sql) {
    await rows(connection, sql);
    // Each named DDL operation commits implicitly. Do not claim a transaction
    // around DDL. Metadata validates the definition on subsequent runs.
    console.log("Applied: " + sql.split(/\s+/).slice(0, 7).join(" "));
  }
  for (const [table, column, definition] of COLUMNS) {
    if (!hasColumn(state, table, column)) {
      await change("ALTER TABLE " + ident(table) + " ADD COLUMN " + ident(column) + " " + definition);
    }
  }
  for (const [table, name, action] of TRIGGERS) {
    if (!state.triggers.has(name.toLowerCase())) {
      await change("CREATE TRIGGER " + ident(name) + " BEFORE INSERT ON " + ident(table) + " FOR EACH ROW " + action);
    }
  }

  // This is the only migration DML. Current duration/fallback is an honest
  // estimate, NOT proof of historical duration. Never overwrite snapshots.
  await connection.beginTransaction();
  try {
    const changed = await rows(connection,
      "UPDATE Consultation c LEFT JOIN ServiceType s ON s.service_id=c.service_id SET c.agreed_duration_min=COALESCE(s.duration_min,60), c.agreed_duration_is_estimated=1 WHERE c.agreed_duration_min IS NULL");
    await connection.commit();
    console.log("Estimated missing duration snapshots: " + changed.affectedRows);
  } catch (error) {
    await connection.rollback();
    throw error;
  }

  if (!state.checks.has(key("Consultation", "chk_consultation_status_v2"))) {
    // Change CHECK and generated expression together; exact-start specialist
    // uniqueness remains in effect throughout the atomic InnoDB ALTER.
    await change("ALTER TABLE Consultation DROP CHECK chk_consultation_status, ADD CONSTRAINT chk_consultation_status_v2 CHECK (" +
      STATUS_NEW + "), MODIFY COLUMN active_slot " + SLOT_DEFINITION);
  }
  for (const [table, name, expression] of CHECKS) {
    if (!state.checks.has(key(table, name))) {
      await change("ALTER TABLE " + ident(table) + " ADD CONSTRAINT " + ident(name) + " CHECK (" + expression + ")");
    }
  }
  for (const [table, name, columns, unique] of INDEXES) {
    if (!state.indexes.has(key(table, name))) {
      await change("ALTER TABLE " + ident(table) + " ADD " + (unique ? "UNIQUE " : "") + "INDEX " + ident(name) + " (" + columns.map(ident).join(", ") + ")");
    }
  }
  const fkClause = (name, column, refTable, refColumn) =>
    "ADD CONSTRAINT " + ident(name) + " FOREIGN KEY (" + ident(column) + ") REFERENCES " + ident(refTable) + " (" + ident(refColumn) + ") ON DELETE RESTRICT";
  for (const [table, name, column, refTable, refColumn] of NEW_FKS) {
    if (!state.fks.has(key(table, name))) {
      await change("ALTER TABLE " + ident(table) + " " + fkClause(name, column, refTable, refColumn));
    }
  }
  for (const [table, oldName, newName, column, refTable, refColumn] of REPLACE_FKS) {
    if (!state.fks.has(key(table, newName))) {
      // Install RESTRICT first; the old FK remains until the new one succeeds.
      // This also avoids MySQL COPY restrictions on DROP+ADD FK in one ALTER.
      await change("ALTER TABLE " + ident(table) + " " + fkClause(newName, column, refTable, refColumn));
    }
    if (state.fks.has(key(table, oldName))) {
      await change("ALTER TABLE " + ident(table) + " DROP FOREIGN KEY " + ident(oldName));
    }
  }
  const after = await metadata(connection);
  validateShape(after, database, true);
  return after;
}

function options(argv) {
  const { values } = parseArgs({ args: argv, options: {
    database: { type: "string" },
    check: { type: "boolean" },
    apply: { type: "boolean" },
    "backup-confirmed": { type: "boolean" },
    "writers-stopped": { type: "boolean" },
    help: { type: "boolean" },
  } });
  if (values.help) return null;
  requireCondition(Boolean(values.check) !== Boolean(values.apply), "Select exactly one of --check or --apply");
  requireCondition(/^[A-Za-z0-9_]{1,64}$/.test(values.database || ""), "Specify --database explicitly (simple MySQL schema name)");
  requireCondition(!values.apply || (values["backup-confirmed"] && values["writers-stopped"]),
    "--apply requires --backup-confirmed AND --writers-stopped. Back up the target and stop every writer first.");
  return values;
}

async function main(argv) {
  const settings = options(argv);
  if (!settings) {
    console.log("node database/migrations/001_consultation_schema.js --database NAME --check");
    console.log("node database/migrations/001_consultation_schema.js --database NAME --apply --backup-confirmed --writers-stopped");
    console.log("Explicit environment: DB_USER, DB_PASSWORD, optional DB_HOST (127.0.0.1), DB_PORT (3306). .env is not read.");
    return;
  }
  requireCondition(Boolean(process.env.DB_USER), "Set DB_USER in this process; .env is not read.");
  requireCondition(process.env.DB_PASSWORD !== undefined, "Set DB_PASSWORD in this process (empty only if intended).");
  const port = Number(process.env.DB_PORT || "3306");
  requireCondition(Number.isInteger(port) && port > 0 && port <= 65535, "Invalid DB_PORT");
  const mysql = require("mysql2/promise");
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || "127.0.0.1",
    port,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: settings.database,
    charset: "utf8mb4",
    connectTimeout: 10000,
    multipleStatements: false,
  });
  const lock = "psychologist-001:" + createHash("sha256").update(settings.database.toLowerCase()).digest("hex").slice(0, 40);
  let locked = false;
  try {
    const target = (await rows(connection, "SELECT DATABASE() AS db, VERSION() AS version"))[0];
    requireCondition(same(target.db, settings.database), "Connected database does not match explicit target");
    const version = /^(\d+)\.(\d+)\.(\d+)/.exec(target.version);
    requireCondition(version && !/MariaDB/i.test(target.version) &&
      (+version[1] > 8 || (+version[1] === 8 && (+version[2] > 0 || +version[3] >= 16))), "MySQL 8.0.16 or later is required");
    console.log("Target: " + target.db + ", MySQL " + target.version + ", mode " + (settings.apply ? "apply" : "check (read-only)"));
    if (settings.apply) {
      // Protect against another migration session. This does not block the app;
      // stopping every writer beforehand is mandatory.
      locked = Number((await rows(connection, "SELECT GET_LOCK(?,0) AS ok", [lock]))[0].ok) === 1;
      requireCondition(locked, "Another migration session holds the lock");
    }
    const before = await metadata(connection);
    validateShape(before, target.db);
    const report = await diagnostics(connection, before);
    console.table(report);
    const incompatible = blockers(report);
    requireCondition(!incompatible.length, "Incompatible legacy data; nothing changed by this run. Review: " + incompatible.map(([k, v]) => k + "=" + v).join(", "));
    if (settings.check) {
      console.log("Read-only preflight complete. Warnings require review; no data or schema was changed.");
      return;
    }
    const after = await apply(connection, target.db, before);
    console.table(await diagnostics(connection, after));
    console.log("Migration 001 schema verified. Warnings are preserved, not repaired automatically.");
  } finally {
    try {
      if (locked) await rows(connection, "SELECT RELEASE_LOCK(?)", [lock]);
    } finally {
      await connection.end();
    }
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    // Errors can include raw SQL/row values; only show our own safe message or
    // a DB error code, not the full driver object or a connection password.
    console.error(error.code ? "Database/argument error: " + error.code + ". Review target, permissions and schema." : error.message);
    console.error("If --apply failed after DDL, some operations may already be committed. Keep writers stopped; run --check and retry after reviewing the issue. No automatic rollback of DDL.");
    process.exitCode = 1;
  });
}
