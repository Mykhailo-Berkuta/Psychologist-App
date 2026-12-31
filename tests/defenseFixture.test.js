"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const f=require("../database/fixtures/defense2027");
const cli=require("../scripts/seed-defense-fixtures");
const {validatePhone,validateEmail}=require("../utils/validation");
function input(now="2026-12-31 16:00:00"){
  return {now,specialists:[{specialist_id:1,status:"Працює"},{specialist_id:2,status:"У відпустці"},{specialist_id:3,status:"Працює"}],
    services:f.SERVICE_KEYS.map(([service_name,format],i)=>({service_id:i+1,service_name,format,duration_min:[60,50,50,90,40,90][i],price:["800.00","1000.00","1200.00","1800.00","700.00","600.00"][i],is_archived:0})),
    topics:f.TOPIC_KEYS.map((topic_name,i)=>({topic_id:i+1,topic_name,is_archived:0})),occupied:[]};
}
function verify(plan){
  const summary=f.summary(plan),cs=plan.consultations;
  assert.equal(cs.length,55);assert.equal(plan.clients.length,10);
  assert.deepEqual(summary.months,{"2026-12":15,"2027-01":18,"2027-02":11,"2027-03":11});
  assert.equal(cs.at(-1).day,"2027-03-31");
  assert.equal(new Set(cs.flatMap(c=>c.payments.map(p=>p.receipt))).size,summary.payments);
  assert.equal(summary.payments,f.receiptKeys.length);
  assert.deepEqual(new Set(cs.flatMap(c=>c.payments.map(p=>p.type))),new Set(["Оплата","Передоплата","Повернення"]));
  assert.deepEqual(new Set(cs.flatMap(c=>c.payments.map(p=>p.method))),new Set(["Картка","Переказ","Готівка"]));
  const paid=cs.filter(c=>c.status==="Проведена"||c.status==="Неявка");
  assert(paid.every(c=>c.end<=plan.now&&f.cents(c.price)===f.netOf(c.payments)));
  for(const c of cs){
    const net=f.netOf(c.payments),price=f.cents(c.price);
    assert.equal(f.money(net),c.net);assert(net>=0n&&net<=price);
    assert(c.payments.every(p=>f.cents(p.amount)>0n&&p.date<=plan.now.slice(0,10)));
    if(price===0n)assert.equal(c.payments.length,0);
    if(f.ACTIVE.has(c.status)){
      assert.equal(plan.clients[c.clientKey-1].status,"Активний");
      if(c.start<=plan.now)assert.equal(net,price);
    }
    if(c.status==="Скасована")assert(c.cancel);
    if(c.status==="Перенесена"){assert(c.rescheduleReason);assert.equal(c.payments.length,0);}
    for(const p of c.payments.filter(p=>p.type!=="Повернення")){
      const origin=cs.find(o=>o.label===p.origin);assert(origin);
      assert(p.date<origin.day,"Synthetic pre-start payment strictly predates the date-only appointment");
    }
    for(const r of c.reminderDefs){
      if(r.state==="ready"){assert(f.ACTIVE.has(c.status));assert(r.at>=plan.now&&c.start>plan.now);}
      else{assert.equal(r.state,"cancelled");assert(["Скасована","Перенесена"].includes(c.status));}
    }
    if(c.predecessor){
      const o=cs.find(a=>a.label===c.predecessor);
      assert.equal(o.status,"Перенесена");assert.equal(o.specialistId,c.specialistId);assert.equal(o.clientKey,c.clientKey);
      for(const field of ["price","duration","serviceId","place","note"])assert.equal(c[field],o[field]);
      assert.deepEqual(c.topicIds,o.topicIds);assert(c.payments.some(p=>p.origin===o.label));
    }
  }
  for(const c of cs)for(const d of cs){
    if(c===d||!(c.clientKey===d.clientKey||c.specialistId===d.specialistId))continue;
    assert(c.start>=d.end||c.end<=d.start);
  }
  assert.deepEqual(new Set(cs.map(c=>c.serviceId)),new Set([1,2,3,4,5,6,null]));
  assert.deepEqual(new Set(cs.flatMap(c=>c.topicIds)),new Set([1,2,3,4,5,6,7,8]));
}
test("DEMO27 calendar covers all policy scenarios and stable January weeks",()=>{
  const plan=f.planFixture(input());verify(plan);
  assert.deepEqual(f.summary(plan).statuses,{"Проведена":6,"Скасована":5,"Неявка":2,"Перенесена":2,"Підтверджена":18,"Запланована":22});
  assert.equal(plan.consultations.find(c=>c.label==="D15").start,"2026-12-31 20:00:00");
  assert(plan.consultations.some(c=>f.ACTIVE.has(c.status)&&c.end<=plan.now&&c.price===c.net));
  for(const [start,end] of [[1,3],[4,10],[11,17],[18,24],[25,31]]){
    const a="2027-01-"+String(start).padStart(2,"0"),b="2027-01-"+String(end).padStart(2,"0");
    assert(plan.consultations.some(c=>c.day>=a&&c.day<=b&&f.ACTIVE.has(c.status)&&c.price===c.net));
  }
  for(const p of plan.clients){assert.equal(validatePhone(p.phone),null);assert.equal(validateEmail(p.email,true),null);assert(p.phone.startsWith("0000")&&p.email.endsWith("@example.com"));}
  assert.deepEqual(f.planFixture(input()),plan);
});
test("fresh import later in January ages only underpaid active slots; no invented attendance or payment dates",()=>{
  const plan=f.planFixture(input("2027-01-26 17:00:00"));verify(plan);
  const old=f.planFixture(input());
  assert.equal(plan.consultations.filter(c=>c.status==="Проведена").length,old.consultations.filter(c=>c.status==="Проведена").length);
  assert.equal(plan.consultations.filter(c=>c.status==="Неявка").length,old.consultations.filter(c=>c.status==="Неявка").length);
  assert(plan.consultations.some(c=>c.label==="D18"&&c.status==="Скасована"&&c.cancel===f.CANCEL_REASON));
  assert(plan.consultations.some(c=>c.label==="D19"&&c.status==="Скасована"&&f.cents(c.net)>0n));
  assert.deepEqual(plan.consultations.map(c=>c.note),old.consultations.map(c=>c.note));
  assert.throws(()=>f.planFixture(input("2027-02-01 00:00:00")),/Initial DEMO27 import/);
  assert.throws(()=>f.planFixture(input("2026-12-30 23:59:59")),/Initial DEMO27 import/);
});
test("DEMO27 interval planner tries different slots, refuses impossible/archived catalogue",()=>{
  const original=f.planFixture(input()),first=original.consultations[0];
  const collision=input();collision.occupied=[{specialist_id:first.specialistId,start:first.start,end:first.end}];
  const alternate=f.planFixture(collision);assert(alternate.consultations[0].specialistId!==first.specialistId||alternate.consultations[0].start!==first.start);
  collision.occupied=[1,3].map(s=>({specialist_id:s,start:"2026-12-01 00:00:00",end:"2026-12-02 00:00:00"}));
  assert.throws(()=>f.planFixture(collision),/No safe time slot for D01/);
  const archived=input();archived.services[0].is_archived=1;assert.throws(()=>f.planFixture(archived),/active service missing/);
  const retired=input();retired.specialists.forEach(s=>s.status="Не працює");assert.throws(()=>f.planFixture(retired),/working specialist/);
});
test("DEMO27 explicit connection and apply guard rejects remote or implicit use",()=>{
  const env={DB_HOST:"127.0.0.1",DB_PORT:"3306",DB_USER:"fixture",DB_PASSWORD:"synthetic"};
  const base=["--database","Psychologist"];
  assert.equal(cli.settings([...base,"--check"],env).apply,false);
  assert.equal(cli.settings([...base,"--apply","--backup-confirmed","--writers-stopped"],env).apply,true);
  assert.throws(()=>cli.settings([...base,"--apply"],env),/backup-confirmed/);
  assert.throws(()=>cli.settings([...base,"--check","--apply"],env),/exactly one/);
  assert.throws(()=>cli.settings([...base,"--check"],{...env,DB_HOST:"remote.example.com"}),/Explicit local/);
  assert.throws(()=>cli.settings([...base,"--check"],{...env,DB_PORT:"1234"}),/port 3306/);
  assert.throws(()=>cli.settings(["--database","mysql","--check"],env),/explicit Psychologist/i);
  assert.throws(()=>cli.settings([...base,"--check"],{...env,DB_PASSWORD:undefined}),/Explicit local/);
});

