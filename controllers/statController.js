"use strict";
const { getPeriod, params, CONSULTATION_PERIOD, cashPayments, aggregateCash,
  groupCashByPeriod, LEDGER_JOIN, DUE, FUTURE_DUE, DEBT, REFUND, ANOMALY, snapshot } = require("../services/reportingService");

const outcomeColumns = `COUNT(c.consultation_id) AS consultations_total,
  SUM(c.status='Проведена') AS consultations_held,
  SUM(c.status='Скасована') AS consultations_cancelled,
  SUM(c.status='Перенесена') AS consultations_rescheduled,
  SUM(c.status='Неявка') AS consultations_no_show,
  SUM(c.status IN ('Запланована','Підтверджена')) AS consultations_open`;
const outcomeKeys = ["consultations_total","consultations_held","consultations_cancelled","consultations_rescheduled","consultations_no_show","consultations_open","duration_minutes","estimated_count"];
const duration = n => `${Math.floor(n/60)} год ${String(n%60).padStart(2,"0")} хв`;
function result(res,view,period,values={}) {
  return res.status(period.error?400:200).render(view,{stats:null,summary:null,cashGroups:[],...period,...values});
}

exports.getSpecialistsStat = async(req,res,next)=>{
  try {
    const period=await getPeriod(req.query);
    if(period.error)return result(res,"stat_specialists",period);
    const values=await snapshot(async query=>{
      const stats=await query(`SELECT sp.specialist_id,sp.full_name,sp.status,${outcomeColumns},
        COALESCE(SUM(CASE WHEN c.status='Проведена' THEN c.agreed_duration_min ELSE 0 END),0) AS duration_minutes,
        COALESCE(SUM(CASE WHEN c.status='Проведена' AND c.agreed_duration_is_estimated=1 THEN 1 ELSE 0 END),0) AS estimated_count
        FROM Specialist sp LEFT JOIN Consultation c ON c.specialist_id=sp.specialist_id AND ${CONSULTATION_PERIOD}
        GROUP BY sp.specialist_id,sp.full_name,sp.status ORDER BY sp.full_name`,params(period));
      const payments=await cashPayments(query,period);
      const cash=aggregateCash(payments,p=>Number(p.specialist_id));
      const summary=Object.fromEntries(outcomeKeys.map(k=>[k,0]));
      for(const row of stats) {
        for(const k of outcomeKeys){ row[k]=Number(row[k]||0); summary[k]+=row[k]; }
        row.duration_display=duration(row.duration_minutes);
        row.income=cash.groups.get(Number(row.specialist_id))?.net||"0.00";
      }
      Object.assign(summary,{duration_display:duration(summary.duration_minutes),income:cash.total.net});
      return {stats,summary,cashGroups:groupCashByPeriod(payments,period.granularity),cash:cash.total};
    });
    return result(res,"stat_specialists",period,values);
  }catch(err){next(err);}
};

exports.getClientsStat=async(req,res,next)=>{
  try {
    const period=await getPeriod(req.query);
    if(period.error)return result(res,"stat_clients",period);
    const stats=await snapshot(async query=>{
      const rows=await query(`SELECT cl.client_id,cl.full_name,cl.status,${outcomeColumns},
        COUNT(CASE WHEN c.status='Проведена' THEN 1 END) AS consultations_count,
        DATE_FORMAT(MAX(CASE WHEN c.status='Проведена' THEN c.consultation_date END),'%Y-%m-%d') AS last_completed_iso,
        DATE_FORMAT(MAX(CASE WHEN c.status='Проведена' THEN c.consultation_date END),'%d.%m.%Y') AS last_completed_display
        FROM Client cl LEFT JOIN Consultation c ON c.client_id=cl.client_id AND ${CONSULTATION_PERIOD}
        GROUP BY cl.client_id,cl.full_name,cl.status ORDER BY consultations_count DESC,cl.full_name`,params(period));
      const balances=await query(`SELECT c.client_id, SUM(${DUE}) AS due_total, SUM(${FUTURE_DUE}) AS future_due_total, SUM(${DEBT}) AS debt,
        SUM(${REFUND}) AS refund_total,SUM(${ANOMALY}) AS anomaly_count
        FROM Consultation c ${LEDGER_JOIN} GROUP BY c.client_id`);
      const byClient=new Map(balances.map(b=>[Number(b.client_id),b]));
      const cash=aggregateCash(await cashPayments(query,period),p=>Number(p.client_id));
      return rows.map(row=>({...row,net_paid:cash.groups.get(Number(row.client_id))?.net||"0.00",
        ...(byClient.get(Number(row.client_id))||{due_total:"0.00",future_due_total:"0.00",debt:"0.00",refund_total:"0.00",anomaly_count:0})}));
    });
    return result(res,"stat_clients",period,{stats});
  }catch(err){next(err);}
};

exports.getServicesStat=async(req,res,next)=>{
  try {
    const period=await getPeriod(req.query);
    if(period.error)return result(res,"stat_services",period);
    // Outcome denominator: completed/cancelled/no-show. Transfers and open
    // appointments are attempts, not final outcomes. No-outcome rate is NULL.
    const columns=`${outcomeColumns},COUNT(CASE WHEN c.status='Проведена' THEN 1 END) AS consultations_count,
      ROUND(AVG(CASE WHEN c.status='Проведена' THEN c.agreed_price END),2) AS average_agreed_price,
      ROUND(100.0*COUNT(CASE WHEN c.status='Скасована' THEN 1 END)/
        NULLIF(COUNT(CASE WHEN c.status IN ('Проведена','Скасована','Неявка') THEN 1 END),0),1) AS cancelled_percent`;
    const stats=await snapshot(query=>query(`SELECT st.service_id,st.service_name,st.format,st.price AS base_price,st.is_archived,${columns}
        FROM ServiceType st LEFT JOIN Consultation c ON c.service_id=st.service_id AND ${CONSULTATION_PERIOD}
        GROUP BY st.service_id,st.service_name,st.format,st.price,st.is_archived
        UNION ALL
        SELECT NULL,'Без вказаної послуги',NULL,NULL,0,${columns}
        FROM Consultation c WHERE c.service_id IS NULL AND ${CONSULTATION_PERIOD}
        HAVING COUNT(*)>0
        ORDER BY consultations_count DESC,service_name`,[...params(period),...params(period)]));
    return result(res,"stat_services",period,{stats});
  }catch(err){next(err);}
};

exports.getTopicsStat=async(req,res,next)=>{
  try {
    const period=await getPeriod(req.query);
    if(period.error)return result(res,"stat_topics",period);
    const stats=await snapshot(query=>query(`SELECT t.topic_id,t.topic_name,t.category,
      COUNT(DISTINCT c.consultation_id) AS consultations_count, COUNT(DISTINCT c.client_id) AS clients_count
      FROM Topic t LEFT JOIN ConsultationTopic ct ON ct.topic_id=t.topic_id
      LEFT JOIN Consultation c ON c.consultation_id=ct.consultation_id AND c.status='Проведена' AND ${CONSULTATION_PERIOD}
      GROUP BY t.topic_id,t.topic_name,t.category ORDER BY consultations_count DESC,t.topic_name`,params(period)));
    return result(res,"stat_topics",period,{stats});
  }catch(err){next(err);}
};
