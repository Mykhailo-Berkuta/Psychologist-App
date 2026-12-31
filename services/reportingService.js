"use strict";

const { runDBCommand, runDBTransaction } = require("../db/connection");
const { databaseCents, decimal, STATUS, isActive } = require("./businessRules");

// SQL sums DECIMAL, JS sums integer cents. A refund is a negative cash
// movement, never an unpaid price. All balances are current, not as-of period.
const NET_SQL = "CASE WHEN payment_type IN ('Передоплата','Оплата') THEN amount WHEN payment_type='Повернення' THEN -amount ELSE 0 END";
const LEDGER_JOIN = `LEFT JOIN (
  SELECT consultation_id, SUM(${NET_SQL}) AS net_paid
  FROM Payment GROUP BY consultation_id
) pt ON pt.consultation_id=c.consultation_id`;
const NET = "COALESCE(pt.net_paid,0.00)";
const END = "DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE)";
const BILLABLE = "c.status IN ('Запланована','Підтверджена','Проведена')";
const CLOSED_NO_SERVICE = "c.status IN ('Скасована','Неявка','Перенесена')";
const DUE = `CASE WHEN ${BILLABLE} AND ${NET} >= 0 THEN GREATEST(c.agreed_price-${NET},0) ELSE 0 END`;
// Only amounts that can still be paid under the pre-start rule belong in
// the operational balance. Historical amounts remain in DUE/DEBT for review.
const FUTURE_DUE = `CASE WHEN c.status IN ('Запланована','Підтверджена') AND c.consultation_date>NOW() THEN ${DUE} ELSE 0 END`;
const DEBT = `CASE WHEN c.status='Проведена' AND ${NET}>=0 THEN GREATEST(c.agreed_price-${NET},0) ELSE 0 END`;
const REFUND = `CASE WHEN ${CLOSED_NO_SERVICE} THEN GREATEST(${NET},0)
  WHEN ${BILLABLE} THEN GREATEST(${NET}-c.agreed_price,0) ELSE 0 END`;
const ANOMALY = `(${NET}<0 OR ${NET}>c.agreed_price
  OR (c.status='Проведена' AND (${NET}<>c.agreed_price OR ${END}>NOW()))
  OR (c.status='Перенесена' AND (${NET}<>0 OR c.reschedule_reason IS NULL
      OR NOT EXISTS(SELECT 1 FROM Consultation child WHERE child.rescheduled_from_id=c.consultation_id))))`;
const CONSULTATION_PERIOD = "c.consultation_date >= ? AND c.consultation_date <= CONCAT(?, ' 23:59:59.999999')";
const PAYMENT_PERIOD = "p.payment_date BETWEEN ? AND ?";
const AMOUNTS = `${NET} AS paid_amount,c.agreed_price-${NET} AS balance,
  ${DUE} AS due_amount,${FUTURE_DUE} AS future_due_amount,${DEBT} AS debt_amount,${REFUND} AS refund_amount,${ANOMALY} AS anomaly`;
const GRANULARITIES = ["day", "month", "year"];

function isValidISODate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number(value.slice(0,4))<1000) return false;
  const date = new Date(value + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0,10) === value;
}

function periodInput(query, defaults, keys = ["startDate","endDate"]) {
  const absent = query[keys[0]] === undefined && query[keys[1]] === undefined;
  const startDate = absent ? defaults.startDate : query[keys[0]];
  const endDate = absent ? defaults.endDate : query[keys[1]];
  const granularity = query.granularity === undefined ? "month" : query.granularity;
  let error = null;
  if (!isValidISODate(startDate) || !isValidISODate(endDate)) error = "Вкажіть коректні дати початку та завершення періоду.";
  else if (startDate > endDate) error = "Дата початку періоду не може бути пізніше дати завершення.";
  else if (!GRANULARITIES.includes(granularity)) error = "Невідома деталізація періоду.";
  return {
    startDate: typeof startDate === "string" ? startDate : "",
    endDate: typeof endDate === "string" ? endDate : "",
    granularity: GRANULARITIES.includes(granularity) ? granularity : "month", error,
  };
}

async function defaultPeriod(query = runDBCommand) {
  const [row] = await query("SELECT DATE_FORMAT(CURDATE(),'%Y-01-01') AS startDate, DATE_FORMAT(CURDATE(),'%Y-12-31') AS endDate");
  return row;
}
async function getPeriod(query, keys) {
  return periodInput(query, await defaultPeriod(), keys);
}
const params = p => [p.startDate,p.endDate];

async function cashPayments(query, period) {
  return query(`SELECT p.payment_id, p.consultation_id, p.origin_consultation_id, p.receipt_number, p.payment_method, p.payment_type, p.amount,
    DATE_FORMAT(p.payment_date,'%Y-%m-%d') AS payment_date,
    c.client_id, c.specialist_id, cl.full_name AS client_name,
    DATE_FORMAT(c.consultation_date,'%Y-%m-%d %H:%i') AS consultation_date,
    DATE_FORMAT(origin.consultation_date,'%Y-%m-%d %H:%i') AS origin_date
    FROM Payment p JOIN Consultation c ON c.consultation_id=p.consultation_id
    JOIN Client cl ON cl.client_id=c.client_id
    LEFT JOIN Consultation origin ON origin.consultation_id=p.origin_consultation_id
    WHERE ${PAYMENT_PERIOD}
    ORDER BY p.payment_date,p.payment_id`,params(period));
}
function emptyCash() { return {income:0n, refunds:0n, net:0n}; }
function addCash(total,p) {
  const amount = databaseCents(p.amount);
  if (p.payment_type === "Повернення") { total.refunds += amount; total.net -= amount; }
  else if (["Передоплата","Оплата"].includes(p.payment_type)) { total.income += amount; total.net += amount; }
  return total;
}
function cashDisplay(total) {
  return Object.fromEntries(Object.entries(total).map(([k,v])=>[k,decimal(v)]));
}
function aggregateCash(payments, group = null) {
  const total = emptyCash(), groups = new Map();
  for (const payment of payments) {
    addCash(total,payment);
    if (group) {
      const key = group(payment);
      if (!groups.has(key)) groups.set(key,emptyCash());
      addCash(groups.get(key),payment);
    }
  }
  return {total:cashDisplay(total), groups:new Map([...groups].map(([key,v])=>[key,cashDisplay(v)]))};
}
function groupCashByPeriod(payments, granularity) {
  if (!GRANULARITIES.includes(granularity)) throw new Error("Invalid granularity");
  const size = {day:10,month:7,year:4}[granularity];
  const {groups} = aggregateCash(payments,p=>p.payment_date.slice(0,size));
  return [...groups].sort(([a],[b])=>a.localeCompare(b)).map(([period,values])=>({period,...values}));
}
function consultationTotals(rows) {
  let paid=0n, due=0n, futureDue=0n, debt=0n, refund=0n, agreed=0n;
  let held_count=0, planned_count=0, anomaly_count=0, nearest_consultation=null;
  for (const c of rows) {
    paid+=databaseCents(c.paid_amount); due+=databaseCents(c.due_amount);
    futureDue+=databaseCents(c.future_due_amount);
    debt+=databaseCents(c.debt_amount); refund+=databaseCents(c.refund_amount);
    if (isActive(c.status) || c.status===STATUS.COMPLETED) agreed+=databaseCents(c.agreed_price);
    if (c.status===STATUS.COMPLETED) held_count++;
    if (isActive(c.status)) {
      planned_count++;
      if (!Number(c.has_started) && (!nearest_consultation || c.consultation_date<nearest_consultation)) nearest_consultation=c.consultation_date;
    }
    anomaly_count+=Number(c.anomaly)?1:0;
  }
  return { attempts:rows.length,held_count,planned_count,anomaly_count,nearest_consultation,
    paid_total:decimal(paid),due_total:decimal(due),future_due_total:decimal(futureDue),debt:decimal(debt),
    refund_total:decimal(refund),agreed_total:decimal(agreed) };
}

// Multiple related queries read one consistent snapshot; no writer locks.
function snapshot(callback) {
  return runDBTransaction(conn=>callback(conn.query),{isolation:"REPEATABLE READ"});
}

module.exports={NET_SQL,LEDGER_JOIN,NET,END,BILLABLE,DUE,FUTURE_DUE,DEBT,REFUND,ANOMALY,AMOUNTS,
  CONSULTATION_PERIOD,PAYMENT_PERIOD,periodInput,defaultPeriod,getPeriod,params,isValidISODate,
  cashPayments,aggregateCash,groupCashByPeriod,consultationTotals,snapshot};
