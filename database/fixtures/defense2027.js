"use strict";

// Calendar facts for a fictional January 2027 thesis defense. DATETIME is
// the database's local wall clock; UTC arithmetic below is only calendar math.
const PREFIX = "[DEMO27]";
const RECEIPT_PREFIX = "D27-";
const CONTACT_PREFIX = "defense2027-";
const CANCEL_REASON = "Не оплачено вчасно";
const ACTIVE = new Set(["Запланована","Підтверджена"]);
const OCCUPIED = new Set([...ACTIVE,"Проведена","Неявка"]);
const SERVICE_KEYS = [
  ["Первинна консультація","Онлайн"],["Індивідуальна терапія","Онлайн"],
  ["Індивідуальна терапія","Офлайн"],["Сімейна консультація","Офлайн"],
  ["Кризова консультація","Онлайн"],["Групова консультація","Онлайн"]
];
const TOPIC_KEYS = ["Тривожність","Особисті межі","Професійне вигорання","Самооцінка","Адаптація","Сімейні стосунки","Кризові ситуації","Батьківство"];
const people = [
  ["Климчук","Анна","Олегівна","1997-04-15","Жінка","Email","Активний","Рекомендація"],
  ["Савчук","Дмитро",null,"1988-09-10","Чоловік","Телефон","Активний","Сайт"],
  ["Гнатюк","Оксана",null,"1993-02-20","Жінка","Telegram","Активний","Telegram"],
  ["Мазур","Артем","Ігорович","2000-06-11","Чоловік","Email","Активний","Сайт"],
  ["Левченко","Катерина",null,"1985-11-09","Жінка","Телефон","Активний","Рекомендація"],
  ["Кравчук","Богдан",null,"1991-08-03","Чоловік","Telegram","Активний","Instagram"],
  ["Мельничук","Валерія",null,"1983-05-21","Жінка","Email","Активний","Сайт"],
  ["Дорошенко","Микита",null,"1995-03-19","Інше","Telegram","Активний","Рекомендація"],
  ["Ковальчук","Лілія",null,"1979-07-07","Жінка","Телефон","Завершив терапію","Рекомендація"],
  ["Олійник","Павло",null,"1998-12-17","Чоловік","Email","На паузі","Сайт"]
];
const clients = people.map(([last_name,first_name,patronymic,birth_date,gender,contact_method,status,contact_source],i)=>({
  key:i+1,last_name,first_name,patronymic,birth_date,gender,contact_method,status,
  contact_source:contact_source+" (демо)",registration_date:"2026-11-15",
  // No real recipient: invalid international zero-prefix and IANA example domain.
  phone:"00002027"+String(i+1).padStart(3,"0"),
  email:CONTACT_PREFIX+String(i+1).padStart(2,"0")+"@example.com"
}));
const scenarios = {
  held:{status:"Проведена",cash:"fullPayment",description:"Проведено; повна оплата до початку"},
  split:{status:"Проведена",cash:"split",description:"Проведено; аванс і доплата до початку"},
  freeHeld:{status:"Проведена",cash:"none",free:true,description:"Проведено без оплати (безоплатна зустріч)"},
  auto:{status:"Скасована",cash:"none",cancel:CANCEL_REASON,description:"Автоскасування без оплати"},
  autoPartial:{status:"Скасована",cash:"partial",cancel:CANCEL_REASON,description:"Автоскасування; аванс до повернення"},
  autoRefund:{status:"Скасована",cash:"partialRefund",cancel:CANCEL_REASON,description:"Автоскасування; частину авансу повернено"},
  refund:{status:"Скасована",cash:"fullRefund",cancel:"Клієнт скасував зустріч",description:"Ручне скасування; аванс повернено"},
  noShow:{status:"Неявка",cash:"full",description:"Неявка після повної оплати; кошти до повернення"},
  freeNoShow:{status:"Неявка",cash:"none",free:true,description:"Неявка на безоплатну зустріч"},
  moved:{status:"Перенесена",cash:"none",description:"Перенесення з явним зв’язком та перенесенням оплати"},
  movedHeld:{status:"Проведена",cash:"transferSplit",description:"Перенесення з явним зв’язком та перенесенням оплати"},
  overdue:{status:"Підтверджена",cash:"full",description:"Оплачено; очікує відмітки про результат"},
  free:{status:"Запланована",cash:"none",free:true,description:"Заплановано; безоплатно"},
  freeConfirmed:{status:"Підтверджена",cash:"none",free:true,description:"Підтверджено; безоплатно"},
  paid:{status:"Запланована",cash:"full",description:"Заплановано; повна передоплата"},
  paidConfirmed:{status:"Підтверджена",cash:"full",description:"Підтверджено; повна передоплата"},
  unpaid:{status:"Запланована",cash:"none",description:"Сценарій без передоплати; при настанні строку — автоскасування"},
  unpaidConfirmed:{status:"Підтверджена",cash:"none",description:"Сценарій підтвердження без оплати; при настанні строку — автоскасування"},
  partial:{status:"Запланована",cash:"partial",description:"Сценарій часткової передоплати; при автоскасуванні аванс до повернення"},
  movedPaid:{status:"Запланована",cash:"transferFull",description:"Перенесення з явним зв’язком та перенесенням оплати"}
};

// date, fictional client key, catalogue service index (zero = уточнюється),
// scenario, predecessor index (1-based), preferred hour (optional).
const rows = [
  ["2026-12-01",1,1,"held"],["2026-12-03",2,3,"split"],
  ["2026-12-05",3,1,"freeHeld"],["2026-12-08",9,2,"held"],
  ["2026-12-10",4,5,"auto"],["2026-12-12",5,4,"autoPartial"],
  ["2026-12-14",6,2,"refund"],["2026-12-16",7,3,"noShow"],
  ["2026-12-17",8,1,"freeNoShow"],["2026-12-18",1,6,"moved"],
  ["2026-12-21",1,6,"movedHeld",10,17],["2026-12-26",10,2,"held"],
  ["2026-12-28",2,2,"overdue"],["2026-12-29",5,5,"autoRefund"],
  ["2026-12-31",3,1,"free",null,20],

  ["2027-01-01",4,1,"free"],["2027-01-02",1,2,"paidConfirmed"],
  ["2027-01-04",2,3,"unpaidConfirmed"],["2027-01-05",3,5,"partial"],
  ["2027-01-06",5,4,"paidConfirmed"],["2027-01-08",6,1,"freeConfirmed"],
  ["2027-01-11",7,6,"unpaid"],["2027-01-13",8,3,"paidConfirmed"],
  ["2027-01-15",1,2,"free"],["2027-01-17",4,2,"moved"],
  ["2027-01-19",5,0,"partial"],["2027-01-20",4,2,"movedPaid",25],
  ["2027-01-22",6,1,"freeConfirmed"],["2027-01-24",7,5,"refund"],
  ["2027-01-25",8,6,"unpaidConfirmed"],["2027-01-27",2,3,"paid"],
  ["2027-01-29",3,1,"free"],["2027-01-31",1,2,"paidConfirmed"],

  ["2027-02-02",4,1,"paid"],["2027-02-04",5,4,"partial"],
  ["2027-02-06",6,3,"freeConfirmed"],["2027-02-09",7,2,"unpaidConfirmed"],
  ["2027-02-11",8,5,"paidConfirmed"],["2027-02-13",1,6,"free"],
  ["2027-02-16",2,3,"paid"],["2027-02-18",3,1,"partial"],
  ["2027-02-20",4,0,"free"],["2027-02-23",5,4,"paidConfirmed"],
  ["2027-02-26",6,2,"unpaid"],

  ["2027-03-02",7,3,"paidConfirmed"],["2027-03-04",8,6,"partial"],
  ["2027-03-06",1,1,"free"],["2027-03-09",2,2,"unpaidConfirmed"],
  ["2027-03-11",3,5,"paid"],["2027-03-13",4,4,"freeConfirmed"],
  ["2027-03-16",5,0,"partial"],["2027-03-18",6,3,"paidConfirmed"],
  ["2027-03-23",7,6,"unpaid"],["2027-03-26",8,2,"free"],
  ["2027-03-31",1,1,"paidConfirmed"]
];
const labels = rows.map((row,i)=>"D"+String(i+1).padStart(2,"0"));
const cashCounts={none:0,full:1,fullPayment:1,split:2,partial:1,fullRefund:2,partialRefund:2,transferFull:1,transferSplit:2};
const receipt=(label,i)=>RECEIPT_PREFIX+label+"-"+(i+1);
function markerNote(i){
  const r=rows[i], linked=rows.findIndex(candidate=>candidate[4]===i+1);
  return PREFIX+" "+(r[4]?labels[r[4]-1]+"/"+labels[i]:linked>=0?labels[i]+"/"+labels[linked]:labels[i])+" · "+scenarios[r[3]].description;
}
const markerSpecs=rows.map((r,i)=>({clientKey:r[1],note:markerNote(i)}));
const receiptKeys=rows.flatMap((r,i)=>Array.from({length:cashCounts[scenarios[r[3]].cash]},(_,j)=>receipt(labels[i],j)));
function requireOk(ok,message){if(!ok)throw new Error(message);}
function cents(value){
  const m=/^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));requireOk(m,"Invalid catalogue price");
  return BigInt(m[1])*100n+BigInt((m[2]||"").padEnd(2,"0"));
}
function money(n){return (n/100n)+"."+String(n%100n).padStart(2,"0");}
function wallMillis(s){return Date.parse(s.replace(" ","T")+"Z");}
function wallString(n){return new Date(n).toISOString().slice(0,19).replace("T"," ");}
function dayOffset(day,delta){return wallString(wallMillis(day+" 00:00:00")+86400000*delta).slice(0,10);}
function smaller(a,b){return a<b?a:b;}
function clockValid(now){return /^202[67]-\d\d-\d\d \d\d:\d\d:\d\d$/.test(now)&&Number.isFinite(wallMillis(now));}
function validateNewClock(now){
  requireOk(clockValid(now)&&now>="2026-12-31 00:00:00"&&now<"2027-02-01 00:00:00",
    "Initial DEMO27 import is for 31.12.2026–31.01.2027; use a new reviewed fixture outside this window");
}
function catalogue(input){
  const working=input.specialists.filter(s=>s.status==="Працює").sort((a,b)=>a.specialist_id-b.specialist_id);
  requireOk(working.length>=1,"At least one working specialist is required");
  const services=SERVICE_KEYS.map(([name,format])=>{
    const candidates=input.services.filter(s=>s.service_name===name&&s.format===format&&Number(s.is_archived)===0);
    requireOk(candidates.length===1,"Required active service missing/ambiguous: "+name+" / "+format);
    const s=candidates[0], price=cents(s.price), duration=Number(s.duration_min);
    requireOk(price>=4n&&price<=9999999n&&Number.isInteger(duration)&&duration>=1&&duration<=480,"Catalogue price/duration outside fixture range");
    return {...s,price,duration};
  });
  const topics=TOPIC_KEYS.map(name=>{
    const candidates=input.topics.filter(t=>t.topic_name===name&&Number(t.is_archived)===0);
    requireOk(candidates.length===1,"Required active topic missing/ambiguous: "+name);
    return Number(candidates[0].topic_id);
  });
  return {working,services,topics};
}
function paymentPlan(spec,price,day,today,label,previous){
  const paidDay=smaller(today,dayOffset(day,-1)),earlyDay=smaller(today,dayOffset(day,-3));
  const half=price/2n;
  const method=["Картка","Переказ","Готівка"][Number(label.slice(1))%3];
  const pay=(amount,date,type,origin=label)=>({amount:money(amount),date,type,method,origin});
  let result=[];
  switch(spec.cash){
    case "none":break;
    case "full":result=[pay(price,paidDay,"Передоплата")];break;
    case "fullPayment":result=[pay(price,paidDay,"Оплата")];break;
    case "split":result=[pay(half,earlyDay,"Передоплата"),pay(price-half,paidDay,"Оплата")];break;
    case "partial":result=[pay(half,earlyDay,"Передоплата")];break;
    case "fullRefund":result=[pay(price,earlyDay,"Передоплата"),pay(price,paidDay,"Повернення")];break;
    case "partialRefund":result=[pay(half,earlyDay,"Передоплата"),pay(half/2n,smaller(today,dayOffset(day,1)),"Повернення")];break;
    case "transferFull":result=[pay(price,smaller(today,dayOffset(previous.day,-2)),"Передоплата",previous.label)];break;
    case "transferSplit":result=[pay(half,smaller(today,dayOffset(previous.day,-2)),"Передоплата",previous.label),pay(price-half,paidDay,"Оплата")];break;
    default:throw new Error("Unknown synthetic payment scenario");
  }
  return result.map((p,i)=>({...p,receipt:receipt(label,i)}));
}
function netOf(payments){return payments.reduce((n,p)=>n+(p.type==="Повернення"?-1n:1n)*cents(p.amount),0n);}
function overlaps(a,b){return a.start<b.end&&a.end>b.start;}
function planFixture(input){
  const now=input.now;validateNewClock(now);
  const today=now.slice(0,10),{working,services,topics}=catalogue(input);
  const occupied=input.occupied.map(r=>({specialistId:Number(r.specialist_id),start:r.start,end:r.end}));
  const plans=[];
  for(const [i,[day,clientKey,serviceKey,kind,predecessor,preferred]] of rows.entries()){
    const label=labels[i],spec=scenarios[kind],person=clients[clientKey-1];
    const previous=predecessor?plans[predecessor-1]:null;
    const service=serviceKey?services[serviceKey-1]:null;
    const price=spec.free?0n:(previous?cents(previous.price):service?service.price:45000n);
    const duration=previous?previous.duration:service?service.duration:60;
    const serviceId=service?Number(service.service_id):null;
    const choices=previous?working.filter(s=>Number(s.specialist_id)===previous.specialistId):
      working.map((_,j)=>working[(i+j)%working.length]);
    const hours=preferred===20?[20,21,22,19,17,15,13,11,9]:preferred?[preferred,...[9,11,13,15,17,19,20,21,22].filter(h=>h!==preferred)]:
      [9,11,13,15,17,19].map((_,j)=>[9,11,13,15,17,19][(i+j)%6]);
    let slot;
    for(const hour of hours){
      const start=day+" "+String(hour).padStart(2,"0")+":00:00",end=wallString(wallMillis(start)+duration*60000);
      if(end.slice(0,10)!==day)continue;
      // Try remaining evening slots for today's free visit first; if its time
      // has passed at a later installation, keep it paid/free awaiting outcome.
      for(const s of choices){
        const specialistId=Number(s.specialist_id);
        const conflict=occupied.some(r=>r.specialistId===specialistId&&overlaps(r,{start,end}))||
          plans.some(r=>(r.specialistId===specialistId||r.clientKey===clientKey)&&overlaps(r,{start,end}));
        if(!conflict){slot={start,end,specialistId};break;}
      }
      if(slot)break;
    }
    requireOk(slot,"No safe time slot for "+label+" on "+day+"; nothing should be inserted");
    const payments=paymentPlan(spec,price,day,today,label,previous),net=netOf(payments);
    let status=spec.status,cancel=spec.cancel||null;
    if(ACTIVE.has(status)&&slot.start<=now&&price>0n&&net<price){status="Скасована";cancel=CANCEL_REASON;}
    requireOk(!["Проведена","Неявка"].includes(status)||(slot.end<=now&&net>=0n&&(status==="Проведена"?net===price:spec.free?net===0n:net===price)),"Invalid historical attendance");
    requireOk(!ACTIVE.has(status)||person.status==="Активний","Inactive client in open fixture");
    requireOk(!previous||(previous.status==="Перенесена"&&previous.clientKey===clientKey&&previous.serviceId===serviceId&&previous.price===money(price)&&previous.duration===duration),"Invalid linked fixture");
    requireOk(net>=0n&&net<=price&&(!spec.free||payments.length===0)&&payments.every(p=>cents(p.amount)>0n&&p.date<=today),"Invalid synthetic ledger");
    const note=markerNote(i);
    const topicIds=previous?previous.topicIds:(i%9===8?[]:[topics[i%topics.length],...(i%3===0?[topics[(i+2)%topics.length]]:[])]);
    const place=previous?previous.place:service?.format==="Онлайн"?"Google Meet (демо)":"Кабінет (демо)";
    const reminderState=ACTIVE.has(status)&&slot.start>now?"ready":
      ["Скасована","Перенесена"].includes(status)?"cancelled":null;
    // Cancelled tasks are unattempted synthetic records, not delivery facts.
    const reminderDefs=reminderState?[["За добу",24],["За годину",1]].map(([type,h])=>({
      type,at:wallString(wallMillis(slot.start)-h*3600000),state:reminderState
    })).filter(r=>reminderState==="cancelled"||r.at>=now):[];
    plans.push({label,day,clientKey,serviceId,...slot,price:money(price),duration,status,cancel,
      rescheduleReason:status==="Перенесена"?"Узгоджено інший день":null,predecessor:previous?.label||null,
      note,topicIds,place,payments,reminderDefs,net:money(net)});
  }
  return {now,clients,consultations:plans};
}
function summary(plan){
  const statuses={},months={};let payments=0,reminders=0,topics=0,received=0n,refunds=0n;
  for(const row of plan.consultations){
    statuses[row.status]=(statuses[row.status]||0)+1;months[row.day.slice(0,7)]=(months[row.day.slice(0,7)]||0)+1;
    reminders+=row.reminderDefs.length;topics+=row.topicIds.length;
    for(const p of row.payments){payments++;if(p.type==="Повернення")refunds+=cents(p.amount);else received+=cents(p.amount);}
  }
  return {clients:plan.clients.length,consultations:plan.consultations.length,months,statuses,payments,reminders,topicLinks:topics,
    received:money(received),refunds:money(refunds),net:money(received-refunds),first:plan.consultations[0].start,last:plan.consultations.at(-1).start};
}
module.exports={PREFIX,RECEIPT_PREFIX,CONTACT_PREFIX,CANCEL_REASON,ACTIVE,OCCUPIED,SERVICE_KEYS,TOPIC_KEYS,clients,rows,labels,markerSpecs,receiptKeys,
  cents,money,netOf,planFixture,summary,validateNewClock};

