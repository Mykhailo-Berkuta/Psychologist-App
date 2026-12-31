"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const ejs=require("ejs");
const partial=fs.readFileSync(path.join(__dirname,"../views/partials/consultation-payment-summary.ejs"),"utf8");
const render=fields=>ejs.render(partial,{c:fields});
const normal={status:"Запланована",agreed_price:"1000.00",paid_amount:"0.00",due_amount:"1000.00",debt_amount:"0.00",refund_amount:"0.00",anomaly:0};

test("compact journal distinguishes exact due, debt, refund, free, paid and reconciliation without recalculating money",()=>{
  const cases=[
    ["unpaid",{},["Ціна","1000.00","До сплати"],["Борг","Частково","Сплачено","Потрібна звірка"]],
    ["partial",{status:"Підтверджена",paid_amount:"250.00",due_amount:"750.00"},["Частково","До сплати","750.00 грн"],["Борг","Сплачено"]],
    ["paid",{paid_amount:"1000.00",due_amount:"0.00"},["Сплачено"],["До сплати","До повернення","Потрібна звірка"]],
    ["free",{agreed_price:"0.00",due_amount:"0.00"},["Безкоштовно"],["Сплачено","До сплати"]],
    ["closed",{status:"Скасована",due_amount:"0.00"},["Без донарахування"],["Сплачено","До сплати","До повернення"]],
    ["cancelled with advance",{status:"Скасована",paid_amount:"250.00",due_amount:"0.00",refund_amount:"250.00"},["До повернення","250.00 грн"],["Повернено","Сплачено","До сплати"]],
    ["no-show with advance",{status:"Неявка",paid_amount:"250.00",due_amount:"0.00",refund_amount:"250.00"},["До повернення","250.00 грн"],["Сплачено","Повернено"]],
    ["legacy rescheduled",{status:"Перенесена",paid_amount:"250.00",due_amount:"0.00",refund_amount:"250.00",anomaly:1},["До повернення","250.00 грн","Потрібна звірка"],["Сплачено","Повернено"]],
    ["completed debt",{status:"Проведена",paid_amount:"250.00",due_amount:"750.00",debt_amount:"750.00",anomaly:1},["Несплачено","750.00 грн","Потрібна звірка"],["Борг","Сплачено","До сплати"]],
    ["started unpaid pending cancellation",{has_started:1},["Несплачено","1000.00 грн"],["До сплати","Борг"]],
    ["overpaid",{paid_amount:"1100.00",due_amount:"0.00",refund_amount:"100.00",anomaly:1},["До повернення","100.00 грн","Потрібна звірка"],["Сплачено","Повернено"]],
    ["negative net",{paid_amount:"-50.00",due_amount:"0.00",anomaly:1},["Нетто","-50.00 грн","Потрібна звірка"],["Сплачено","Безкоштовно"]],
    ["completed exact paid but other anomaly",{status:"Проведена",paid_amount:"1000.00",due_amount:"0.00",anomaly:1},["Потрібна звірка"],["Сплачено"]],
    ["contradictory supplied aliases",{paid_amount:"250.00",due_amount:"750.00",refund_amount:"100.00",anomaly:1},["До сплати","750.00 грн","До повернення","100.00 грн","Потрібна звірка"],["Сплачено"]],
    ["unknown net",{paid_amount:undefined,agreed_price:"0.00",due_amount:"0.00"},["Дані оплати неповні"],["Безкоштовно","Сплачено"]],
    ["malformed money",{paid_amount:"oops",due_amount:"0.00"},["Дані оплати неповні"],["Сплачено","Безкоштовно"]],
    ["missing status",{status:undefined,paid_amount:"1000.00",due_amount:"0.00"},["Дані оплати неповні"],["Сплачено","Безкоштовно"]],
    ["contradictory supplied debt and refund",{debt_amount:"100.00",due_amount:"0.00",refund_amount:"50.00"},["Несплачено","100.00 грн","До повернення","50.00 грн","Потрібна звірка"],["Борг","Сплачено"]],
    ["exact large decimal",{agreed_price:"9007199254740993.01",paid_amount:"9007199254740993.01",due_amount:"0.00"},["9007199254740993.01","Сплачено"],["Потрібна звірка"]]
  ];
  for(const [label,patch,required,forbidden] of cases){
    const c={...normal,...patch};
    c.future_due_amount=["Запланована","Підтверджена"].includes(c.status)&&!c.has_started?c.due_amount:"0.00";
    const html=render(c);
    for(const text of required)assert(html.includes(text),label+" missing: "+text);
    for(const text of forbidden)assert(!html.includes(text),label+" misleading: "+text);
  }
  const empty=render({status:"Запланована"});
  assert(empty.includes("—")&&empty.includes("Дані оплати неповні"));
  assert(!empty.includes("0.00")&&!empty.includes("Безкоштовно")&&!empty.includes("Сплачено"));
});
