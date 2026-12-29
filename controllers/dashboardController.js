"use strict";
const {snapshot,NET_SQL,NET,LEDGER_JOIN,END,DEBT,DUE,REFUND,ANOMALY}=require("../services/reportingService");
exports.getDashboard=async(req,res,next)=>{
  try{
    const data=await snapshot(async query=>{
      const [activeClients]=await query("SELECT COUNT(*) AS total FROM Client WHERE status='Активний'");
      const [counts]=await query(`SELECT
        COALESCE(SUM(c.status IN ('Запланована','Підтверджена') AND ${END}>NOW() AND c.consultation_date<DATE_ADD(CURDATE(),INTERVAL 1 DAY)),0) AS today,
        COALESCE(SUM(c.status IN ('Запланована','Підтверджена') AND ${END}>NOW() AND c.consultation_date<DATE_ADD(NOW(),INTERVAL 7 DAY)),0) AS next_week,
        COALESCE(SUM(c.status IN ('Запланована','Підтверджена') AND ${END}<=NOW()),0) AS overdue,
        COALESCE(SUM(c.status IN ('Запланована','Підтверджена') AND c.consultation_date<=NOW() AND ${END}>NOW()),0) AS current_count
        FROM Consultation c`);
      const [failed]=await query(`SELECT COUNT(*) AS total FROM Reminder r JOIN Consultation c ON c.consultation_id=r.consultation_id
        WHERE ((r.dispatch_state='ready' AND r.delivery_status='Помилка' AND r.scheduled_at IS NOT NULL AND c.status IN ('Запланована','Підтверджена') AND c.consultation_date>NOW()) OR r.dispatch_state='unknown')`);
      const [income]=await query(`SELECT COALESCE(SUM(${NET_SQL}),0.00) AS total FROM Payment
        WHERE payment_date>=DATE_FORMAT(CURDATE(),'%Y-%m-01') AND payment_date<=LAST_DAY(CURDATE())`);
      const upcomingConsultations=await query(`SELECT c.consultation_id,c.client_id,
        DATE_FORMAT(c.consultation_date,'%Y-%m-%dT%H:%i') AS consultation_date_iso,
        DATE_FORMAT(c.consultation_date,'%d.%m.%Y %H:%i') AS consultation_date,
        (c.consultation_date<=NOW() AND ${END}>NOW()) AS in_progress,
        c.status,cl.full_name AS client_name,sp.full_name AS specialist_name,COALESCE(st.service_name,'Уточнюється') AS service_name
        FROM Consultation c JOIN Client cl ON cl.client_id=c.client_id JOIN Specialist sp ON sp.specialist_id=c.specialist_id
        LEFT JOIN ServiceType st ON st.service_id=c.service_id
        WHERE c.status IN ('Запланована','Підтверджена') AND ${END}>NOW() ORDER BY c.consultation_date,c.consultation_id LIMIT 8`);
      const debts=await query(`SELECT c.consultation_id,c.client_id,DATE_FORMAT(c.consultation_date,'%d.%m.%Y %H:%i') AS consultation_date,
        cl.full_name AS client_name,${DEBT} AS balance
        FROM Consultation c JOIN Client cl ON cl.client_id=c.client_id ${LEDGER_JOIN}
        WHERE ${DEBT}>0 ORDER BY balance DESC,c.consultation_date,c.consultation_id LIMIT 8`);
      const [finance]=await query(`SELECT COALESCE(SUM(${DEBT}),0.00) AS debt_total,COALESCE(SUM(${DUE}),0.00) AS due_total,
        COALESCE(SUM(${REFUND}),0.00) AS refund_total,COALESCE(SUM(${ANOMALY}),0) AS anomaly_count
        FROM Consultation c ${LEDGER_JOIN}`);
      const overdueConsultations=await query(`SELECT c.consultation_id,c.client_id,c.consultation_date,
        DATE_FORMAT(c.consultation_date,'%d.%m.%Y %H:%i') AS consultation_date_label,
        cl.full_name AS client_name,sp.full_name AS specialist_name,c.agreed_price-${NET} AS balance,
        (${NET}<0) AS invalid_net
        FROM Consultation c JOIN Client cl ON cl.client_id=c.client_id JOIN Specialist sp ON sp.specialist_id=c.specialist_id
        ${LEDGER_JOIN} WHERE c.status IN ('Запланована','Підтверджена') AND ${END}<=NOW()
        ORDER BY c.consultation_date,c.consultation_id LIMIT 6`);
      return {counters:{activeClients:activeClients.total,consultationsToday:counts.today,consultationsNextWeek:counts.next_week,
        currentCount:counts.current_count,failedReminders:failed.total,monthlyIncome:income.total},
        upcomingConsultations,debts,overdueConsultations,overdueConsultationCount:counts.overdue,finance};
    });
    res.render("dashboard",data);
  }catch(err){next(err);}
};
