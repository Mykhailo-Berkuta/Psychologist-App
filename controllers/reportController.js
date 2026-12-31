"use strict";

const {serverError}=require("../utils/respond");
const {getPeriod,defaultPeriod,AMOUNTS,LEDGER_JOIN,consultationTotals,cashPayments,aggregateCash,groupCashByPeriod,snapshot}=require("../services/reportingService");
const {decimal,databaseCents}=require("../services/businessRules");
const {colors,addReportHeader,addReportText,addIdentity,drawFacts,drawMetrics,drawEmptyState,keepTableGroup,createReportDocument,drawTable,formatPdfDate,formatPdfDateTime,formatPdfMoney,sendPdf}=require("../utils/pdf");

const money=amount=>formatPdfMoney(amount)+" грн";
const fact=(label,value)=>({label,value});
const part=(text,style={})=>({text,style});
const stack=(...parts)=>({parts});
const secondary={size:8.5,color:colors.muted};
const emphasis={size:9,bold:true};
const statusColor=status=>status==="Проведена"?colors.accent:
  status==="Скасована"||status==="Неявка"?colors.danger:colors.text;
const moneyColor=value=>databaseCents(value)<0n?colors.danger:colors.text;
const balanceCell=c=>{
  const parts=[];
  if(databaseCents(c.due_amount)>0n)parts.push(part((databaseCents(c.future_due_amount)>0n?"До сплати: ":"Несплачено: ")+formatPdfMoney(c.due_amount),{color:colors.warning}));
  if(databaseCents(c.refund_amount)>0n)parts.push(part("До повернення: "+formatPdfMoney(c.refund_amount),{color:colors.warning}));
  if(Number(c.anomaly))parts.push(part("Потрібна звірка",{color:colors.danger,bold:true}));
  return parts.length?stack(...parts):stack(part("—",secondary));
};
function consultationTimeCell(value){
  const formatted=formatPdfDateTime(value),parts=formatted.split(" ");
  return parts.length===2?stack(part(parts[0],emphasis),part(parts[1],secondary)):formatted;
}

function buildClientDocument(client,consultations){
  const doc=createReportDocument();
  addReportHeader(doc,"Картка клієнта",{context:client.full_name||""});
  addIdentity(doc,client.full_name,client.status);
  drawFacts(doc,[
    fact("Дата народження",formatPdfDate(client.birth_date)),fact("Вік",client.age??"—"),
    fact("Стать",client.gender||"—"),fact("Спосіб зв'язку",client.contact_method||"—"),
    fact("Телефон",client.phone||"—"),fact("Email",client.email||"—"),
    fact("Джерело",client.contact_source||"—"),fact("Дата реєстрації",formatPdfDate(client.registration_date))
  ],{columns:2,title:"Дані клієнта",gap:7,boldValues:false});
  const m=consultationTotals(consultations);
  drawMetrics(doc,[
    {label:"Чиста сума оплат",value:money(m.paid_total),color:databaseCents(m.paid_total)<0n?colors.danger:colors.accent},
    {label:"До сплати за майбутні",value:money(m.future_due_total),color:databaseCents(m.future_due_total)>0n?colors.warning:colors.text},
    {label:"До повернення",value:money(m.refund_total),color:databaseCents(m.refund_total)>0n?colors.warning:colors.text}
  ],{title:"Поточний підсумок"});
  drawFacts(doc,[
    fact("Записів (усі спроби)",m.attempts),fact("Проведено",m.held_count),fact("Відкриті",m.planned_count),fact("Записів для звірки",m.anomaly_count)
  ],{columns:4,gap:5,valueSize:10.5});
  drawFacts(doc,[
    fact("Узгоджена вартість відкритих і проведених",money(m.agreed_total)),
    ...(databaseCents(m.debt)>0n?[fact("Несплачено у проведених записах (звірка)",money(m.debt))]:[])
  ],{columns:2,gap:4});
  addReportText(doc,"До сплати: лише майбутні консультації. До повернення: не факт повернення.",{style:{size:8.5,color:colors.muted},after:10});
  if(!consultations.length)drawEmptyState(doc,"Історія записів","Консультацій немає");
  else drawTable(doc,[
    {header:"Дата й час",width:67},{header:"Психолог / послуга",width:164},{header:"Статус",width:85},
    {header:"Узгоджено /\nнетто, грн",width:96,align:"right"},{header:"Залишки, грн",width:103}
  ],consultations.map(c=>[
    consultationTimeCell(c.consultation_date),
    stack(part(c.specialist_name,emphasis),part(c.service_name||"Уточнюється",secondary)),
    stack(part(c.status,{color:statusColor(c.status)})),
    stack(part(formatPdfMoney(c.agreed_price),{size:9.5,bold:true}),part("Нетто: "+formatPdfMoney(c.paid_amount),{...secondary,color:moneyColor(c.paid_amount)})),
    balanceCell(c)
  ]),{title:"Історія записів",compact:true});
  return doc;
}

const cashColumns=[{header:"Група / підсумок",width:166},{header:"Надходження",width:117,align:"right"},
  {header:"Повернення",width:112,align:"right"},{header:"Чисті надходження",width:120,align:"right"}];
const cashRow=(label,x)=>[label,formatPdfMoney(x.income),formatPdfMoney(x.refunds),
  stack(part(formatPdfMoney(x.net),{color:moneyColor(x.net)}))];
function referenceCell(p){
  const origin=p.origin_date?("№"+p.origin_consultation_id+" "+formatPdfDateTime(p.origin_date)):"Початкова невідома";
  if(p.origin_date&&p.origin_consultation_id!=null&&p.origin_consultation_id===p.consultation_id)
    return stack(part(origin));
  return stack(part(origin,{color:p.origin_date?colors.text:colors.muted}),
    part("→ №"+p.consultation_id+" "+formatPdfDateTime(p.consultation_date),secondary));
}
function buildFinancialDocument(period,payments){
  const doc=createReportDocument(),periodLabel=`Період оплат: ${formatPdfDate(period.startDate)} - ${formatPdfDate(period.endDate)} (включно).`;
  const {total,groups}=aggregateCash(payments,p=>p.payment_method);
  addReportHeader(doc,"Фінансовий звіт за період",{subtitle:periodLabel});
  drawMetrics(doc,[
    {label:"Чисті надходження",value:money(total.net),color:databaseCents(total.net)<0n?colors.danger:colors.accent},
    {label:"Надходження",value:money(total.income)},
    {label:"Повернення",value:money(total.refunds),color:databaseCents(total.refunds)>0n?colors.danger:colors.text}
  ]);
  addReportText(doc,"Рух коштів за датою платежу: передоплата й оплата - надходження, повернення - видаток. Це не оцінка вартості послуг за датою консультації.",{style:{size:9,color:colors.muted},after:12});
  if(!payments.length)drawEmptyState(doc,"Платежі за період","За обраний період платежів немає");
  else drawTable(doc,[
    {header:"Дата оплати /\n№ квитанції",width:105},{header:"Клієнт",width:115},
    {header:"Консультація\nпочаткова → поточна",width:128},{header:"Тип / спосіб",width:92},{header:"Сума, грн",width:75,align:"right"}
  ],payments.map(p=>[
    stack(part(formatPdfDate(p.payment_date),emphasis),part(p.receipt_number,secondary)),
    stack(part(p.client_name,emphasis)),
    referenceCell(p),
    stack(part(p.payment_type,{color:p.payment_type==="Повернення"?colors.danger:colors.text}),part(p.payment_method,secondary)),
    stack(part(formatPdfMoney(decimal(databaseCents(p.amount)*(p.payment_type==="Повернення"?-1n:1n))),{size:9.5,bold:true,color:p.payment_type==="Повернення"?colors.danger:colors.text}))
  ]),{title:"Платежі за період",compact:true,after:7});
  const methodRows=[...["Готівка","Картка","Переказ"].map(method=>cashRow(method,groups.get(method)||{income:"0.00",refunds:"0.00",net:"0.00"})),cashRow("Разом",total)];
  const methodOptions={title:"Підсумки за способами оплати, грн",totalRow:methodRows.length-1,compact:true,keepTogether:true,after:7};
  const grouped=groupCashByPeriod(payments,period.granularity),groupTitle="Рух коштів за "+({day:"днями",month:"місяцями",year:"роками"}[period.granularity])+", грн";
  const groupRows=grouped.map(row=>cashRow(row.period,row)),groupOptions={title:groupTitle,compact:true,keepTogether:grouped.length<=6};
  if(groupRows.length>0&&groupRows.length<=6)keepTableGroup(doc,cashColumns,[{rows:methodRows,options:methodOptions},{rows:groupRows,options:groupOptions}]);
  drawTable(doc,cashColumns,methodRows,methodOptions);
  if(!groupRows.length)drawEmptyState(doc,groupTitle,"Немає руху коштів.");
  else drawTable(doc,cashColumns,groupRows,groupOptions);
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
