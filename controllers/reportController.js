"use strict";

const {serverError}=require("../utils/respond");
const {getPeriod,defaultPeriod,AMOUNTS,LEDGER_JOIN,consultationTotals,cashPayments,aggregateCash,groupCashByPeriod,snapshot}=require("../services/reportingService");
const {decimal,databaseCents}=require("../services/businessRules");
const {addReportHeader,addReportText,addSectionHeading,createReportDocument,drawTable,formatPdfDate,formatPdfDateTime,formatPdfMoney,sendPdf}=require("../utils/pdf");

const details=[{header:"Поле",width:155},{header:"Значення",width:360}];
const money=amount=>formatPdfMoney(amount)+" грн";
const balanceText=c=>[
  databaseCents(c.due_amount)>0n?"До сплати: "+formatPdfMoney(c.due_amount):"",
  databaseCents(c.refund_amount)>0n?"До повернення: "+formatPdfMoney(c.refund_amount):"",
  Number(c.anomaly)?"Потрібна звірка":""
].filter(Boolean).join("\n")||"—";
function buildClientDocument(client,consultations){
  const doc=createReportDocument(); addReportHeader(doc,"Картка клієнта");
  addSectionHeading(doc,"Дані клієнта");
  drawTable(doc,details,[["ПІБ",client.full_name],["Вік",client.age??"—"],["Дата народження",formatPdfDate(client.birth_date)],
    ["Стать",client.gender||"—"],["Телефон",client.phone||"—"],["Email",client.email||"—"],["Спосіб зв'язку",client.contact_method||"—"],
    ["Джерело",client.contact_source||"—"],["Дата реєстрації",formatPdfDate(client.registration_date)],["Статус",client.status]]);
  addSectionHeading(doc,"Історія записів");
  if(!consultations.length)addReportText(doc,"Консультацій немає");
  else drawTable(doc,[
    {header:"Дата й час",width:76},{header:"Психолог",width:84},{header:"Послуга",width:80},
    {header:"Статус",width:65},{header:"Узгоджено",width:58,align:"right"},
    {header:"Нетто",width:58,align:"right"},{header:"Залишки, грн",width:94}
  ],consultations.map(c=>[formatPdfDateTime(c.consultation_date),c.specialist_name,c.service_name||"Уточнюється",c.status,
    formatPdfMoney(c.agreed_price),formatPdfMoney(c.paid_amount),balanceText(c)]),{fontSize:7.5});
  const m=consultationTotals(consultations);
  addSectionHeading(doc,"Поточний підсумок");
  drawTable(doc,details,[["Записів (усі спроби)",m.attempts],["Проведено",m.held_count],["Відкриті",m.planned_count],
    ["Узгоджена вартість відкритих і проведених",money(m.agreed_total)],["Чиста сума оплат",money(m.paid_total)],
    ["До сплати (включно з історичним боргом)",money(m.due_total)],["З них історичний борг",money(m.debt)],
    ["До повернення (не факт повернення)",money(m.refund_total)],["Записів для звірки",m.anomaly_count]]);
  return doc;
}

const cashColumns=[{header:"Група / підсумок",width:180},{header:"Надходження",width:112,align:"right"},
  {header:"Повернення",width:112,align:"right"},{header:"Чисті надходження",width:111,align:"right"}];
const cashRow=(label,x)=>[label,formatPdfMoney(x.income),formatPdfMoney(x.refunds),formatPdfMoney(x.net)];
function buildFinancialDocument(period,payments){
  const doc=createReportDocument();addReportHeader(doc,"Фінансовий звіт за період");
  addReportText(doc,`Період оплат: ${formatPdfDate(period.startDate)} — ${formatPdfDate(period.endDate)} (включно).`);
  addReportText(doc,"Рух коштів за датою платежу: передоплата й оплата — надходження, повернення — видаток. Це не оцінка вартості послуг за датою консультації.");
  if(!payments.length)addReportText(doc,"За обраний період платежів немає");
  else drawTable(doc,[
    {header:"Дата оплати",width:60},{header:"№ квитанції",width:75},{header:"Клієнт",width:93},
    {header:"Початкова → поточна консультація",width:104},{header:"Спосіб",width:55},{header:"Тип",width:68},{header:"Сума, грн",width:60,align:"right"}
  ],payments.map(p=>[formatPdfDate(p.payment_date),p.receipt_number,p.client_name,
    (p.origin_date?('№'+p.origin_consultation_id+' '+formatPdfDateTime(p.origin_date)):"Початкова невідома")+
      (p.origin_consultation_id!=null && p.origin_consultation_id===p.consultation_id?"":"\n→ №"+p.consultation_id+" "+formatPdfDateTime(p.consultation_date)),
    p.payment_method,p.payment_type,formatPdfMoney(decimal(databaseCents(p.amount)*(p.payment_type==="Повернення"?-1n:1n)))]),{fontSize:7.5});
  const {total,groups}=aggregateCash(payments,p=>p.payment_method);
  addSectionHeading(doc,"Підсумки за способами оплати");
  drawTable(doc,cashColumns,[...["Готівка","Картка","Переказ"].map(method=>cashRow(method,groups.get(method)||{income:"0.00",refunds:"0.00",net:"0.00"})),cashRow("Разом",total)],{fontSize:7.5});
  addSectionHeading(doc,"Рух коштів за "+({day:"днями",month:"місяцями",year:"роками"}[period.granularity]));
  const grouped=groupCashByPeriod(payments,period.granularity);
  if(!grouped.length)addReportText(doc,"Немає руху коштів.");
  else drawTable(doc,cashColumns,grouped.map(row=>cashRow(row.period,row)),{fontSize:7.5});
  return doc;
}

exports.getReportsPage=async(req,res,next)=>{
  try{const p=await defaultPeriod();res.render("reports",{from:p.startDate,to:p.endDate});}catch(err){next(err);}
};
exports.getClientReport=async(req,res)=>{
  const raw=req.params.id,clientId=Number(raw);
  if(!/^\d+$/.test(raw)||!Number.isSafeInteger(clientId)||clientId<1||clientId>2147483647)return res.status(404).send("Клієнта не знайдено");
  try{
    const data=await snapshot(async query=>{
      const [client]=await query(`SELECT client_id,full_name,TIMESTAMPDIFF(YEAR,birth_date,CURDATE()) AS age,
        DATE_FORMAT(birth_date,'%Y-%m-%d') AS birth_date,gender,phone,email,contact_method,contact_source,
        DATE_FORMAT(registration_date,'%Y-%m-%d') AS registration_date,status FROM Client WHERE client_id=?`,[clientId]);
      if(!client)return null;
      const consultations=await query(`SELECT c.consultation_id,c.status,c.agreed_price,DATE_FORMAT(c.consultation_date,'%Y-%m-%d %H:%i') AS consultation_date,
        (c.consultation_date<=NOW()) AS has_started,${AMOUNTS},sp.full_name AS specialist_name,st.service_name
        FROM Consultation c JOIN Specialist sp ON sp.specialist_id=c.specialist_id
        LEFT JOIN ServiceType st ON st.service_id=c.service_id ${LEDGER_JOIN}
        WHERE c.client_id=? ORDER BY c.consultation_date,c.consultation_id`,[clientId]);
      return {client,consultations};
    });
    if(!data)return res.status(404).send("Клієнта не знайдено");
    sendPdf(res,buildClientDocument(data.client,data.consultations),`client-card-${clientId}.pdf`);
  }catch(err){serverError(res,err,"Формування картки клієнта у PDF",false);}
};
exports.getFinancialReport=async(req,res)=>{
  try{
    const period=await getPeriod(req.query,["from","to"]);
    if(period.error)return res.status(400).send(period.error);
    const payments=await snapshot(query=>cashPayments(query,period));
    sendPdf(res,buildFinancialDocument(period,payments),`financial-report-${period.startDate}_${period.endDate}.pdf`);
  }catch(err){serverError(res,err,"Формування фінансового PDF-звіту",false);}
};
exports.buildClientDocument=buildClientDocument;
exports.buildFinancialDocument=buildFinancialDocument;
