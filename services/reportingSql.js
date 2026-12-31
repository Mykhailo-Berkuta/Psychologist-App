"use strict";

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
module.exports={NET_SQL,LEDGER_JOIN,NET,END,BILLABLE,DUE,FUTURE_DUE,DEBT,REFUND,ANOMALY,AMOUNTS,CONSULTATION_PERIOD,PAYMENT_PERIOD};
