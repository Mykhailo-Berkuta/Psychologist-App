"use strict";
process.env.PSYCHOLOGIST_SKIP_DOTENV="1";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const reporting=require("../services/reportingService");
const reminders=require("../services/reminderService");
const {createReportDocument,drawTable,sendPdf}=require("../utils/pdf");
const {Writable}=require("node:stream");

test("period validation uses actual calendar days and exact allowed granularity",()=>{
  const defaults={startDate:"2030-01-01",endDate:"2030-12-31"};
  assert.deepEqual(reporting.periodInput({},defaults),{...defaults,granularity:"month",error:null});
  assert.equal(reporting.isValidISODate("2028-02-29"),true);
  assert.equal(reporting.isValidISODate("2026-02-29"),false);
  assert.equal(reporting.isValidISODate("0999-12-31"),false);
  for(const query of [
    {startDate:"2030-01-01"}, {startDate:["2030-01-01"],endDate:"2030-12-31"},
    {startDate:"2030-12-31",endDate:"2030-01-01"},{granularity:"week"},{granularity:["day","month"]}
  ])assert(reporting.periodInput(query,defaults).error);
});
test("cash groups remain exact and refunds can produce negative period net",()=>{
  const payments=[
    {payment_date:"2026-01-31",payment_type:"Передоплата",amount:"0.10"},
    {payment_date:"2026-02-01",payment_type:"Оплата",amount:"0.20"},
    {payment_date:"2026-03-01",payment_type:"Повернення",amount:"0.30"},
  ];
  assert.deepEqual(reporting.aggregateCash(payments).total,{income:"0.30",refunds:"0.30",net:"0.00"});
  assert.deepEqual(reporting.groupCashByPeriod(payments,"month"),[
    {period:"2026-01",income:"0.10",refunds:"0.00",net:"0.10"},
    {period:"2026-02",income:"0.20",refunds:"0.00",net:"0.20"},
    {period:"2026-03",income:"0.00",refunds:"0.30",net:"-0.30"}
  ]);
  assert.deepEqual(reporting.aggregateCash([]).total,{income:"0.00",refunds:"0.00",net:"0.00"});
});
test("operational future due stays separate from exact historical balances",()=>{
  const base={paid_amount:"0.00",due_amount:"0.00",debt_amount:"0.00",future_due_amount:"0.00",refund_amount:"0.00",agreed_price:"0.00",has_started:0,anomaly:0};
  const rows=[
    {...base,status:"Запланована",due_amount:"100.37",future_due_amount:"100.37",agreed_price:"100.37"},
    {...base,status:"Підтверджена",due_amount:"0.02",future_due_amount:"0.02",agreed_price:"0.12",paid_amount:"0.10"},
    {...base,status:"Проведена",has_started:1,due_amount:"999.89",debt_amount:"999.89",agreed_price:"999.89",anomaly:1},
    {...base,status:"Запланована",has_started:1,due_amount:"20.00",agreed_price:"20.00"},
    {...base,status:"Скасована",has_started:1,paid_amount:"12.34",refund_amount:"12.34"},
    {...base,status:"Підтверджена",due_amount:"9007199254740993.01",future_due_amount:"9007199254740993.01",agreed_price:"9007199254740993.01"}
  ];
  const totals=reporting.consultationTotals(rows);
  assert.equal(totals.future_due_total,"9007199254741093.40");
  assert.equal(totals.due_total,"9007199254742113.29");
  assert.equal(totals.debt,"999.89");
  assert.equal(totals.refund_total,"12.34");
  assert.equal(totals.anomaly_count,1);
  assert.equal(reporting.consultationTotals([]).future_due_total,"0.00");
});

test("reminders use DB-clock exact boundaries; active confirmation not payment",()=>{
  const c={status:"Підтверджена",start_sql:"2028-02-29 12:00:00",start_label:"29.02.2028 о 12:00",contact_method:"Телефон",
    specialist_name:"Тест",day_at:"2028-02-28 12:00:00",hour_at:"2028-02-29 11:00:00"};
  for(const [now,n] of [["2028-02-28 12:00:00",2],["2028-02-28 12:00:01",1],["2028-02-29 11:00:00",1],["2028-02-29 11:00:01",0],["2028-02-29 12:00:00",0]]){
    assert.equal(reminders.buildReminders({...c,now_sql:now}).length,n);
  }
  assert.equal(reminders.buildReminders({...c,status:"Скасована",now_sql:"2028-02-28 00:00:00"}).length,0);
});
test("PDF footer never creates phantom pages; header fits before first row",async()=>{
  for(const [count,nearBottom] of [[1,false],[100,false],[1,true]]){
    const doc=createReportDocument();
    if(nearBottom)doc.y=doc.page.height-doc.page.margins.bottom-10;
    drawTable(doc,[{header:"Українська назва",width:515}],Array.from({length:count},(_,i)=>["Тестовий рядок "+i]));
    const expected=doc.bufferedPageRange().count;
    let chunks=[];
    const sink=new Writable({write(chunk,_encoding,done){chunks.push(Buffer.from(chunk));done();}});
    sink.set=()=>sink;
    const finished=new Promise((resolve,reject)=>sink.on("finish",resolve).on("error",reject));
    sendPdf(sink,doc,"test.pdf");
    await finished;
    const pdf=Buffer.concat(chunks).toString("latin1");
    assert.equal((pdf.match(/\/Type \/Page\b/g)||[]).length,expected);
    assert(expected>=1);
  }
});

test("force-invalidation of a claimed reminder at the exact planned time creates no duplicate",async()=>{
  const c={status:"Підтверджена",start_sql:"2028-02-29 12:00:00",start_label:"29.02.2028 о 12:00",
    contact_method:"Телефон",specialist_name:"Тест",day_at:"2028-02-28 12:00:00",hour_at:"2028-02-29 11:00:00",now_sql:"2028-02-29 11:00:00"};
  const task={...reminders.buildReminders(c)[0],reminder_id:9,dispatch_state:"claimed",delivery_status:"Очікує"};
  const writes=[];
  const conn={query:async(sql,params)=>{
    if(sql.startsWith("SELECT consultation_id FROM Consultation"))return [{consultation_id:1}];
    if(sql.includes("FROM Consultation c JOIN Client"))return [c];
    if(sql.includes("FROM Reminder WHERE consultation_id"))return [task];
    if(sql.startsWith("UPDATE Reminder")||sql.includes("INSERT INTO Reminder")){writes.push(params);return {affectedRows:1};}
    throw new Error("Unexpected query");
  }};
  assert.deepEqual(await reminders.syncRemindersForConsultation(conn,1,{force:true}),[]);
  assert.deepEqual(writes,[["unknown",9]]);
});
