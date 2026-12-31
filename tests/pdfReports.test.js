"use strict";

process.env.PSYCHOLOGIST_SKIP_DOTENV="1";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {Writable}=require("node:stream");
const {finished}=require("node:stream/promises");
const PDFDocument=require("pdfkit");
const {buildClientDocument,buildFinancialDocument}=require("../controllers/reportController");
const {createReportDocument,drawTable,sendPdf}=require("../utils/pdf");

const client={
  full_name:"Климчук Анна Олегівна",age:29,birth_date:"1997-04-15",gender:"Жінка",
  phone:"00002027001",email:"sample-client@example.com",contact_method:"Email",
  contact_source:"Рекомендація (демо)",registration_date:"2026-09-10",status:"Активний",
};
const consultation=(i,patch={})=>({
  consultation_id:i,consultation_date:"2026-12-01 09:00",status:"Проведена",has_started:1,
  specialist_name:"Коваль Олена",service_name:"Первинна консультація",
  agreed_price:"800.00",paid_amount:"800.00",due_amount:"0.00",future_due_amount:"0.00",debt_amount:"0.00",
  refund_amount:"0.00",anomaly:0,...patch,
});
const period={startDate:"2026-12-01",endDate:"2027-03-31",granularity:"month"};
const payment=(i,patch={})=>({
  consultation_id:i,origin_consultation_id:i,receipt_number:"PDF-TEST-"+String(i).padStart(3,"0"),
  payment_date:"2026-12-01",consultation_date:"2027-01-03 14:15",origin_date:"2027-01-03 14:15",
  client_name:"Климчук Анна",payment_method:"Картка",payment_type:"Оплата",amount:"800.00",...patch,
});

/**
 * Record the actual drawing calls, not the source data. The capture uses the
 * same PDFKit font/options/geometry as the PDF and detects accidental text
 * pagination. Each captured document is then finalized to a real PDF stream.
 * No Poppler or external test dependency is needed for routine npm test.
 */
function capture(build) {
  const calls=[];
  const original=PDFDocument.prototype.text;
  PDFDocument.prototype.text=function(text,x,y,options){
    const page=this.page;
    const value=String(text);
    const height=this.heightOfString(value,options);
    const entry={value,x,y,width:options.width,height,page,bodyBottom:page.height-page.margins.bottom};
    calls.push(entry);
    const result=original.call(this,text,x,y,options);
    assert.equal(this.page,page,"Text flow unexpectedly created a new page instead of the planned row break");
    return result;
  };
  let doc;
  try {doc=build();}
  finally {PDFDocument.prototype.text=original;}
  const pages=doc.bufferedPageRange().count;
  assert(pages>=1);
  for(const entry of calls){
    assert(entry.x>=39.9&&entry.x+entry.width<=entry.page.width-39.5,"Text horizontally outside print margins: "+entry.value);
    assert(entry.y>=39.9&&entry.y+entry.height<=entry.bodyBottom+0.2,"Text vertically outside body bounds: "+entry.value);
    assert(Number.isFinite(entry.height));
  }
  const pageNumber=entry=>doc._pageBuffer.indexOf(entry.page)+1;
  return {doc,calls,pages,pageNumber,values:calls.map(c=>c.value)};
}
async function finalize(rendered) {
  const {doc,pages}=rendered,chunks=[],headers={},footers=[];
  const original=doc.text;
  doc.text=function(value,...args){
    if(String(value).startsWith("Сторінка "))footers.push(String(value));
    return original.call(this,value,...args);
  };
  const sink=new Writable({write(chunk,_encoding,done){chunks.push(Buffer.from(chunk));done();}});
  sink.set=(key,value)=>{headers[key]=value;return sink;};
  sendPdf(sink,doc,"sample.pdf");await finished(sink);
  const buffer=Buffer.concat(chunks),pdf=buffer.toString("latin1");
  assert.equal(buffer.subarray(0,4).toString(),"%PDF");
  assert.equal(headers["Content-Type"],"application/pdf");
  assert.equal(headers["Cache-Control"],"no-store");
  assert.equal(headers["Content-Disposition"],'inline; filename="sample.pdf"');
  assert.equal((pdf.match(/\/Type \/Page\b/g)||[]).length,pages,"Footer must not create phantom pages");
  assert.deepEqual(footers,Array.from({length:pages},(_,i)=>`Сторінка ${i+1} з ${pages}`));
  assert(pdf.includes("/ToUnicode"),"Text must remain a searchable Unicode PDF, not raster images");
}
function includesAll(rendered,values){for(const value of values)assert(rendered.values.includes(value),"Missing PDF text: "+value);}
function once(rendered,value){assert.equal(rendered.values.filter(v=>v===value).length,1,"Missing or repeated PDF detail "+value);}
const firstCall=(rendered,value)=>rendered.calls.find(c=>c.value===value);

test("client report puts exact current balances and profile ahead of complete consultation history",async()=>{
  const rows=[
    consultation(1),consultation(2,{consultation_date:"2026-12-07 13:15",status:"Запланована",has_started:0,
      service_name:null,agreed_price:"1000.00",paid_amount:"250.00",due_amount:"750.00",future_due_amount:"750.00"}),
    consultation(3,{consultation_date:"2026-12-11 17:00",status:"Скасована",
      agreed_price:"500.00",paid_amount:"150.00",refund_amount:"150.00"}),
    consultation(4,{consultation_date:"2026-12-15 17:00",agreed_price:"900.00",paid_amount:"0.00",due_amount:"900.00",debt_amount:"900.00",anomaly:1}),
  ];
  const render=capture(()=>buildClientDocument(client,rows));
  assert.equal(render.pages,1);
  includesAll(render,[
    "Картка клієнта","ПІБ",client.full_name,"Статус: Активний","15.04.1997",client.phone,client.email,client.contact_source,
    "29","Жінка","Email","10.09.2026","Поточний підсумок","1200.00 грн","750.00 грн","150.00 грн",
    "2700.00 грн","900.00 грн","Несплачено у проведених записах (звірка)","Записів (усі спроби)","Проведено","Відкриті",
    "До сплати: лише майбутні консультації. До повернення: не факт повернення.",
    "Історія записів","07.12.2026","13:15","Коваль Олена","Первинна консультація","Уточнюється",
    "Запланована","Скасована","Проведена","1000.00","Нетто: 250.00","До сплати: 750.00","Несплачено: 900.00","До повернення: 150.00","Потрібна звірка"
  ]);
  assert(render.values.indexOf("Поточний підсумок")<render.values.indexOf("Історія записів"));
  assert(render.values.includes("До сплати за майбутні"));
  assert(!render.values.includes("1650.00 грн")&&!render.values.some(v=>/борг/i.test(v)));
  await finalize(render);
});

test("client profile and history handle empty, long and multi-page records",async()=>{
  const empty=capture(()=>buildClientDocument({...client,age:null,email:null,birth_date:null},[]));
  assert.equal(empty.pages,1);
  includesAll(empty,["Консультацій немає","0.00 грн","—"]);assert(!empty.values.some(v=>/звірк/i.test(v)));await finalize(empty);
  const name="Ж".repeat(150),email="a".repeat(243)+"@example.com",service="П".repeat(150),specialist="К".repeat(150);
  const long=capture(()=>buildClientDocument({...client,full_name:name,email,contact_source:"Д".repeat(100)},[
    consultation(1,{specialist_name:specialist,service_name:service,agreed_price:"999999.99",paid_amount:"0.00",
      due_amount:"999999.99",debt_amount:"999999.99",anomaly:1})
  ]));
  includesAll(long,[name,email,service,specialist,"999999.99 грн","Несплачено: 999999.99"]);await finalize(long);
  const rows=Array.from({length:80},(_,i)=>consultation(i+1,{specialist_name:"Психолог "+String(i+1).padStart(3,"0")}));
  const multi=capture(()=>buildClientDocument(client,rows));assert(multi.pages>1&&multi.pages<=6);
  for(const c of rows)once(multi,c.specialist_name);
  assert.equal(multi.values.filter(v=>v==="Дата й час").length,multi.pages,"Repeating history headers on every occupied history page");
  assert.equal(multi.values.filter(v=>v==="Історія записів (продовження)").length,multi.pages-1);
  await finalize(multi);
});

test("financial report preserves payment date, receipt, origin link, exact signed refunds and totals",async()=>{
  const rows=[payment(1),payment(2,{payment_type:"Передоплата",amount:"200.10",payment_method:"Готівка"}),
    payment(3,{origin_consultation_id:null,origin_date:null,amount:"500.20",payment_method:"Переказ"}),
    payment(4,{origin_consultation_id:3,origin_date:"2026-12-03 12:45",payment_type:"Повернення",amount:"600.30",payment_method:"Переказ"})];
  const render=capture(()=>buildFinancialDocument(period,rows));
  assert.equal(render.pages,1);
  includesAll(render,[
    "Фінансовий звіт за період","Період оплат: 01.12.2026 - 31.03.2027 (включно).",
    "900.00 грн","1500.30 грн","600.30 грн","01.12.2026","№1 03.01.2027 14:15","Початкова невідома",
    "→ №3 03.01.2027 14:15","№3 03.12.2026 12:45","→ №4 03.01.2027 14:15","-600.30","Повернення","Передоплата",
    "Підсумки за способами оплати, грн","Рух коштів за місяцями, грн","2026-12","Разом","Готівка","Картка","Переказ"
  ]);
  assert(render.values.indexOf("900.00 грн")<render.values.indexOf("Платежі за період"),"Net cash summary must precede ledger");
  for(const p of rows)once(render,p.receipt_number);
  await finalize(render);
});

test("financial report paginates large, empty, long and negative reports without losing ledger entries",async()=>{
  const empty=capture(()=>buildFinancialDocument(period,[]));assert.equal(empty.pages,1);
  includesAll(empty,["За обраний період платежів немає","Немає руху коштів.","0.00 грн","Разом"]);
  await finalize(empty);
  const longReceipt="R".repeat(30),longName="Н".repeat(150);
  const negative=capture(()=>buildFinancialDocument(period,[payment(1,{client_name:longName,receipt_number:longReceipt,
    consultation_id:2147483647,origin_consultation_id:2147483646,payment_type:"Повернення",amount:"999999.99"})]));
  assert.equal(negative.pages,1);
  includesAll(negative,["-999999.99 грн","-999999.99",longName,longReceipt,"№2147483646 03.01.2027 14:15","→ №2147483647 03.01.2027 14:15"]);
  await finalize(negative);
  const ten=capture(()=>buildFinancialDocument(period,Array.from({length:10},(_,i)=>payment(i+1))));
  assert.equal(ten.pages,1,"Typical short ledger and both grouped summaries should fit A4");
  await finalize(ten);
  const twelve=capture(()=>buildFinancialDocument(period,Array.from({length:12},(_,i)=>payment(i+1))));
  assert.equal(twelve.pageNumber(firstCall(twelve,"Підсумки за способами оплати, грн")),
    twelve.pageNumber(firstCall(twelve,"Рух коштів за місяцями, грн")),"Short grouped summaries stay together");
  await finalize(twelve);
  const rows=Array.from({length:120},(_,i)=>payment(i+1,{amount:"999999.99",payment_type:i===119?"Повернення":"Оплата"}));
  const large=capture(()=>buildFinancialDocument(period,rows));
  assert(large.pages>1&&large.pages<=9);
  for(const p of rows)once(large,p.receipt_number);
  includesAll(large,["117999998.82 грн","118999998.81 грн","999999.99 грн","-999999.99","Платежі за період (продовження)"]);
  assert.equal(large.pageNumber(firstCall(large,"Підсумки за способами оплати, грн")),
    large.pageNumber(firstCall(large,"Рух коштів за місяцями, грн")));
  await finalize(large);
});

test("table heading is never stranded when a tall first row requires a new page",async()=>{
  const render=capture(()=>{
    const doc=createReportDocument();doc.y=doc.page.height-doc.page.margins.bottom-18;
    drawTable(doc,[{header:"Дата",width:515}], [["Тестовий рядок ".repeat(45)],["Другий рядок"]],{title:"Заголовок"});
    return doc;
  });
  assert.equal(render.pages,2);
  assert.equal(render.pageNumber(firstCall(render,"Заголовок")),2);
  assert.equal(render.pageNumber(firstCall(render,"Дата")),2);
  assert.equal(render.pageNumber(firstCall(render,"Другий рядок")),2);
  await finalize(render);
});

