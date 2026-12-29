"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const mysql = require("mysql2/promise");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const isolated = process.env.BUSINESS_TEST_ISOLATED === "1";

test("HTTP consultation, booking and payment invariants on isolated MySQL", { skip: !isolated && "Requires an explicitly isolated MySQL test instance (README)", timeout: 90000 }, async t => {
  // Before any DML or importing app (which creates a pool), verify the target.
  // A normal app/database, a working .env and default MySQL port are rejected.
  const port = Number(process.env.DB_PORT);
  assert.equal(process.env.DB_HOST, "127.0.0.1");
  assert(Number.isInteger(port) && port > 0 && port <= 65535 && port !== 3306 && port !== 33060);
  assert.equal(process.env.DB_NAME, "Psychologist_step2_test");
  assert(process.env.DB_USER && process.env.DB_PASSWORD !== undefined);
  const targetDir = path.resolve(process.env.BUSINESS_TEST_DATADIR || "");
  const tempDir = path.resolve(os.tmpdir()) + path.sep;
  assert(targetDir.toLowerCase().startsWith(tempDir.toLowerCase()));
  assert(path.basename(path.dirname(targetDir)).startsWith("psychologist-step2-"));
  const db = await mysql.createConnection({
    host: "127.0.0.1", port, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME, charset: "utf8mb4",
  });
  let server, closePool;
  const query = async (sql, args = []) => (await db.query(sql, args))[0];
  const row = async (sql, args = []) => (await query(sql, args))[0];
  try {
    const target = await row("SELECT @@datadir AS data_dir, @@port AS port, DATABASE() AS db");
    assert.equal(Number(target.port), port);
    assert.equal(target.db.toLowerCase(), "psychologist_step2_test");
    assert.equal(path.resolve(target.data_dir).toLowerCase(), targetDir.toLowerCase());
    for (const table of ["Client","Specialist","ServiceType","Consultation","Topic","ConsultationTopic","Payment","Reminder"]) {
      assert.equal(Number((await row("SELECT COUNT(*) AS n FROM " + table)).n), 0, "Test schema must be newly created and empty");
    }
    process.env.PSYCHOLOGIST_SKIP_DOTENV = "1";
    process.env.REMINDER_JOB = "off";
    process.env.NODE_ENV = "test";
    process.env.SESSION_SECRET = crypto.randomBytes(32).toString("hex");
    process.env.ADMIN_LOGIN = "step2-test";
    const password = crypto.randomBytes(16).toString("hex");
    const salt = crypto.randomBytes(16).toString("hex");
    process.env.ADMIN_PASSWORD_HASH = "scrypt$" + salt + "$" + crypto.scryptSync(password, Buffer.from(salt, "hex"), 64).toString("hex");

    const today = (await row("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d")).d;
    function day(offset) {
      const dt = new Date(today + "T00:00:00Z");
      dt.setUTCDate(dt.getUTCDate() + offset);
      return dt.toISOString().slice(0,10);
    }
    function date(offset, time = "10:00") { return day(offset) + "T" + time; }
    const clients = [], specialists = [];
    for (let i=0; i<6; i++) clients.push((await query(
      "INSERT INTO Client(full_name,phone,contact_method,status) VALUES(?,?,'Телефон','Активний')",
      ["Test client " + i,"06790000" + String(i).padStart(2,"0")])).insertId);
    for (let i=0; i<4; i++) specialists.push((await query(
      "INSERT INTO Specialist(full_name,specialization,education,experience_years,phone,status) VALUES(?,'Test','Test',1,?,'Працює')",
      ["Test specialist " + i,"06780000" + String(i).padStart(2,"0")])).insertId);
    const serviceId = (await query("INSERT INTO ServiceType(service_name,format,duration_min,price) VALUES('Test session','Онлайн',50,1000.00)")).insertId;
    const topicId = (await query("INSERT INTO Topic(topic_name) VALUES('Test topic')")).insertId;
    const archivedService = (await query("INSERT INTO ServiceType(service_name,format,duration_min,price,is_archived) VALUES('Archived','Онлайн',50,100,1)")).insertId;
    const archivedTopic = (await query("INSERT INTO Topic(topic_name,is_archived) VALUES('Archived topic',1)")).insertId;

    const app = require("../index");
    closePool = require("../db/connection").closePool;
    server = await new Promise(resolve => {
      const listening = app.listen(0,"127.0.0.1",() => resolve(listening));
    });
    const base = "http://127.0.0.1:" + server.address().port;
    const login = await fetch(base + "/login", {method:"POST",redirect:"manual",headers:{"Content-Type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({login:"step2-test",password,next:"/consultations"})});
    assert.equal(login.status,302);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const request = async (url, body, method = "POST", asForm = false) => {
      const headers = asForm ? {Cookie:cookie} : {Cookie:cookie,Accept:"application/json"};
      if (body !== undefined) headers["Content-Type"] = asForm ? "application/x-www-form-urlencoded" : "application/json";
      if (asForm) headers["X-Requested-With"] = "fetch";
      const r = await fetch(base + url,{method,headers,redirect:"manual",...(body === undefined ? {} : {body:asForm ? new URLSearchParams(body) : JSON.stringify(body)})});
      const text = await r.text();
      let json; try { json = JSON.parse(text); } catch {}
      return { status:r.status, text, json };
    };
    const expect = async (url, body, status, method = "POST", form = false) => {
      const result = await request(url,body,method,form);
      assert.equal(result.status,status,url + ": " + result.text.slice(0,250));
      return result;
    };
    const booking = (ci, si, start, extras = {}) => ({client_id:String(clients[ci]),specialist_id:String(specialists[si]),service_id:String(serviceId),
      consultation_date:start,status:"Запланована",agreed_price:"1000.00",meeting_place:"Test",topic_ids:[topicId],notes:"Test notes",...extras});
    const lookup = async (ci, si, start) => Number((await row(
      "SELECT consultation_id FROM Consultation WHERE client_id=? AND specialist_id=? AND consultation_date=?",
      [clients[ci],specialists[si],start.replace("T"," ")])).consultation_id);
    const create = async (ci,si,start,extras = {}) => {
      await expect("/add_consultation",booking(ci,si,start,extras),302);
      return lookup(ci,si,start);
    };
    const cRow = cid => row("SELECT c.*,DATE_FORMAT(consultation_date,'%Y-%m-%dT%H:%i:%s') AS dt FROM Consultation c WHERE consultation_id=?",[cid]);
    const net = async cid => (await row("SELECT COALESCE(SUM(CASE WHEN payment_type='Повернення' THEN -amount ELSE amount END),0) AS net FROM Payment WHERE consultation_id=?",[cid])).net;
    let receiptCount = 0;
    const payment = (cid, amount, type="Оплата", receipt="TEST-" + (++receiptCount)) => ({
      consultation_id:String(cid),payment_date:today,amount:String(amount),payment_method:"Готівка",payment_type:type,receipt_number:receipt,
    });
    async function legacy(ci,si,start,price="1000.00",status="Запланована",duration=50) {
      return (await query("INSERT INTO Consultation(client_id,specialist_id,service_id,consultation_date,status,agreed_price,agreed_duration_min,cancel_reason) VALUES(?,?,?,?,?,?,?,?)",
        [clients[ci],specialists[si],serviceId,start.replace("T"," "),status,price,duration,status==="Скасована"?"Synthetic cancellation":null])).insertId;
    }

    await t.test("parallel specialist/client overlap, half-open boundary and precise form rejection", async () => {
      let results = await Promise.all([
        request("/add_consultation",booking(0,0,date(20,"10:00"))),
        request("/add_consultation",booking(1,0,date(20,"10:30"))),
      ]);
      assert.deepEqual(results.map(r=>r.status).sort(),[302,409]);
      const first = await row("SELECT DATE_FORMAT(consultation_date,'%H:%i') AS start FROM Consultation WHERE specialist_id=? AND DATE(consultation_date)=?",[specialists[0],day(20)]);
      const endpoint = first.start==="10:00" ? "10:50" : "11:20";
      await create(2,0,date(20,endpoint));
      results = await Promise.all([
        request("/add_consultation",booking(3,1,date(21,"10:00"))),
        request("/add_consultation",booking(3,2,date(21,"10:20"))),
      ]);
      assert.deepEqual(results.map(r=>r.status).sort(),[302,409]);
      const bad = await expect("/add_consultation",{...booking(4,3,date(22)),status:"Проведена",topic_ids:String(topicId)},400,"POST",true);
      assert.match(bad.json.error,/Запланована/);
      await expect("/add_consultation",booking(4,3,date(22),{service_id:String(archivedService)}),409);
      await expect("/add_consultation",booking(4,3,date(22),{topic_ids:[archivedTopic]}),409);
    });

    await t.test("confirmation independent of money; immutable snapshot; reschedule reason and transfer", async () => {
      const old = await create(0,0,date(23));
      await expect("/consultations/"+old+"/confirm",undefined,200);
      assert.equal((await cRow(old)).status,"Підтверджена");
      assert.equal(Number(await net(old)),0);
      assert(Number((await row("SELECT COUNT(*) AS n FROM Reminder WHERE consultation_id=? AND delivery_status='Очікує'",[old])).n)>0);
      await expect("/add_payment",payment(old,"400","Передоплата"),201);
      const oldPayment = await row("SELECT payment_id,origin_consultation_id FROM Payment WHERE consultation_id=?",[old]);
      await query("UPDATE ServiceType SET duration_min=90 WHERE service_id=?",[serviceId]);
      assert.equal((await cRow(old)).agreed_duration_min,50);
      await create(1,0,date(23,"10:50")); // old duration remains 50, new service duration 90
      await expect("/consultations/"+old,booking(2,0,date(23),{status:"Підтверджена",agreed_price:"1000.00"}),409,"PUT");
      await expect("/consultations/"+old,booking(0,0,date(23),{status:"Проведена"}),409,"PUT");
      await expect("/consultations/"+old,booking(0,0,date(24),{status:"Підтверджена"}),409,"PUT");
      await expect("/consultations/"+old,booking(0,0,date(23),{status:"Підтверджена",agreed_price:"399.99"}),409,"PUT");
      // Form-level errors must be JSON when the existing ui.js intercepts a form.
      const bad = await expect("/consultations/"+old+"/reschedule",{new_consultation_date:date(24),reason:"  "},400,"POST",true);
      assert.match(bad.json.error,/Причина/);
      await expect("/consultations/"+old+"/reschedule",{new_consultation_date:date(24),reason:"Test transfer"},302);
      const previous = await cRow(old);
      const successor = await row("SELECT * FROM Consultation WHERE rescheduled_from_id=?",[old]);
      assert.equal(previous.status,"Перенесена"); assert.equal(previous.reschedule_reason,"Test transfer");
      assert.equal(previous.notes,"Test notes"); assert.equal(successor.status,"Запланована");
      assert.equal(successor.agreed_duration_min,50); assert.equal(successor.agreed_price,"1000.00");
      assert.equal((await row("SELECT COUNT(*) AS n FROM ConsultationTopic WHERE consultation_id=?",[successor.consultation_id])).n,1);
      const moved = await row("SELECT consultation_id,origin_consultation_id FROM Payment WHERE payment_id=?",[oldPayment.payment_id]);
      assert.equal(moved.consultation_id,successor.consultation_id); assert.equal(moved.origin_consultation_id,old);
      assert.equal(Number(await net(old)),0); assert.equal(Number(await net(successor.consultation_id)),400);
      assert.equal(Number((await row("SELECT COUNT(*) AS n FROM Reminder WHERE consultation_id=? AND delivery_status='Очікує' AND dispatch_state IN ('ready','claimed')",[old])).n),0);
      assert(Number((await row("SELECT COUNT(*) AS n FROM Reminder WHERE consultation_id=? AND dispatch_state='cancelled'",[old])).n)>0);
      await expect("/consultations/"+old+"/reschedule",{new_consultation_date:date(25),reason:"duplicate transfer"},409);
      await expect("/consultations/"+old,undefined,409,"DELETE");
      await expect("/consultations/"+successor.consultation_id,undefined,409,"DELETE");
      await expect("/payments/"+oldPayment.payment_id,payment(successor.consultation_id,"1"),409,"PUT");
      await expect("/payments/"+oldPayment.payment_id,undefined,409,"DELETE");
      await expect("/add_payment",payment(old,"1"),409);
      // A linked successor without payments also protects the reschedule chain.
      const empty = await create(4,3,date(26));
      await expect("/consultations/"+empty+"/reschedule",{new_consultation_date:date(27),reason:"Test chain"},302);
      const child = await row("SELECT consultation_id FROM Consultation WHERE rescheduled_from_id=?",[empty]);
      await expect("/consultations/"+child.consultation_id,undefined,409,"DELETE");
    });

    await t.test("concurrent payment limit, duplicate receipts, confirmation/complete timing", async () => {
      const cid = await create(1,1,date(28));
      const first = payment(cid,"700","Передоплата");
      const second = payment(cid,"700","Передоплата");
      const results = await Promise.all([request("/add_payment",first),request("/add_payment",second)]);
      assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
      const accepted = results[0].status===201 ? first : second;
      await expect("/add_payment",accepted,200);
      await expect("/add_payment",{...accepted,amount:"600"},409);
      assert.equal(Number(await net(cid)),700);
      const invalid = await expect("/add_payment",{...payment(cid,"301","Передоплата")},409,"POST",true);
      assert.match(invalid.json.error,/залишок/);
      await expect("/consultations/"+cid+"/complete",undefined,409);
      await expect("/consultations/"+cid+"/no-show",undefined,409);
      const malformed = await expect("/add_payment",payment(cid,"1e2"),400);
      assert.match(malformed.json.error,/десяткове/);
    });

    await t.test("complete requires end and exact payment; free and legacy debt", async () => {
      const nowRow=await row("SELECT DATE_FORMAT(DATE_SUB(NOW(),INTERVAL 5 MINUTE),'%Y-%m-%dT%H:%i:%s') AS dt");
      const inProgress=await legacy(2,2,nowRow.dt,"0.00");
      await expect("/consultations/"+inProgress+"/complete",undefined,409);
      const cid=await legacy(5,3,date(-1),"1000.00");
      await expect("/consultations/"+cid+"/complete",undefined,409);
      await expect("/add_payment",payment(cid,"400"),201);
      await expect("/consultations/"+cid+"/complete",undefined,409);
      await expect("/add_payment",payment(cid,"600"),201);
      await expect("/consultations/"+cid+"/complete",undefined,200);
      assert.equal((await cRow(cid)).status,"Проведена"); assert.equal(Number(await net(cid)),1000);
      await expect("/consultations/"+cid+"/complete",undefined,409);
      await expect("/add_payment",payment(cid,"0.01","Повернення"),409);
      await expect("/consultations/"+cid,undefined,409,"DELETE");
      const free=await legacy(0,0,date(-2),"0.00");
      await expect("/consultations/"+free+"/complete",undefined,200);
      assert.equal((await cRow(free)).status,"Проведена");
      const debt=await legacy(3,1,date(-3),"1000.00","Проведена");
      await expect("/add_payment",payment(debt,"1000"),201);
      assert.equal(Number(await net(debt)),1000);
    });

    await t.test("cancel and refund are distinct; concurrent refund caps; no-show after end", async () => {
      const cid=await create(2,2,date(29));
      await expect("/add_payment",payment(cid,"500","Передоплата"),201);
      const cancelled=await expect("/consultations/"+cid+"/cancel",{reason:"Test cancellation"},200);
      assert.equal(cancelled.json.pendingRefund,"500.00");
      assert.equal(Number(await net(cid)),500, "cancel did not invent refund");
      await expect("/add_payment",payment(cid,"1"),409);
      const results=await Promise.all([request("/add_payment",payment(cid,"400","Повернення")),request("/add_payment",payment(cid,"400","Повернення"))]);
      assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
      assert.equal(Number(await net(cid)),100);
      await expect("/add_payment",payment(cid,"100","Повернення"),201);
      assert.equal(Number(await net(cid)),0);
      const ns=await legacy(3,3,date(-4),"100.00");
      await expect("/add_payment",payment(ns,"100"),201);
      const response=await expect("/consultations/"+ns+"/no-show",undefined,200);
      assert.equal(response.json.pendingRefund,"100.00");
      assert.equal((await cRow(ns)).status,"Неявка");
      await expect("/add_payment",payment(ns,"100","Повернення"),201);
    });

    await t.test("racing complete/refund and cancel/payment cannot create incoherent ledger", async () => {
      const cid=await legacy(4,2,date(-5),"1000.00");
      await expect("/add_payment",payment(cid,"1000"),201);
      let result=await Promise.all([request("/consultations/"+cid+"/complete"),request("/add_payment",payment(cid,"100","Повернення"))]);
      const status=(await cRow(cid)).status;
      assert(result.some(r=>r.status===409));
      assert(status==="Проведена" ? Number(await net(cid))===1000 : status==="Запланована" && Number(await net(cid))===900);
      const upcoming=await create(3,3,date(30));
      result=await Promise.all([request("/consultations/"+upcoming+"/cancel",{reason:"Concurrent cancellation"}),request("/add_payment",payment(upcoming,"250","Передоплата"))]);
      assert.equal(result[0].status,200);
      assert([201,409].includes(result[1].status));
      assert.equal((await cRow(upcoming)).status,"Скасована");
      assert.equal(Number(await net(upcoming)),Number(result[0].json.pendingRefund));
    });

    await t.test("concurrent transfer/payment and permitted deletion of a new unpaid future booking", async () => {
      const old=await create(4,1,date(32));
      await expect("/add_payment",payment(old,"200","Передоплата"),201);
      const competing=payment(old,"100","Передоплата");
      const results=await Promise.all([
        request("/consultations/"+old+"/reschedule",{new_consultation_date:date(33),reason:"Concurrent transfer"}),
        request("/add_payment",competing),
      ]);
      assert.equal(results[0].status,302);
      assert([201,409].includes(results[1].status));
      assert.equal((await cRow(old)).status,"Перенесена");
      assert.equal(Number(await net(old)),0);
      const successor=await row("SELECT consultation_id FROM Consultation WHERE rescheduled_from_id=?",[old]);
      assert.equal(Number(await net(successor.consultation_id)),results[1].status===201?300:200);
      const origins=await query("SELECT origin_consultation_id FROM Payment WHERE consultation_id=?",[successor.consultation_id]);
      assert(origins.every(p=>Number(p.origin_consultation_id)===old));
      const deletable=await create(4,2,date(34));
      await expect("/consultations/"+deletable,undefined,200,"DELETE");
      assert(!(await cRow(deletable)));
    });
    await t.test("archive used service/topic preserves history and blocks only new choices", async () => {
      const current=await create(0,0,date(35));
      await expect("/services/"+serviceId,undefined,409,"DELETE");
      await expect("/topics/"+topicId,undefined,409,"DELETE");
      await expect("/services/"+serviceId+"/archive",{archived:true},200,"PUT");
      await expect("/topics/"+topicId+"/archive",{archived:true},200,"PUT");
      assert.equal((await cRow(current)).service_id,serviceId);
      assert.equal(Number((await row("SELECT COUNT(*) AS n FROM ConsultationTopic WHERE consultation_id=? AND topic_id=?",[current,topicId])).n),1);
      await expect("/add_consultation",booking(0,0,date(36)),409);
      // Rescheduling preserves an already agreed archived service/topic;
      // neither the catalogue nor the original consultation is rewritten.
      await expect("/consultations/"+current+"/reschedule",{new_consultation_date:date(37),reason:"Archived catalogue preservation"},302);
      const successor=await row("SELECT * FROM Consultation WHERE rescheduled_from_id=?",[current]);
      assert.equal(successor.service_id,serviceId);
      assert.equal(Number((await row("SELECT COUNT(*) AS n FROM ConsultationTopic WHERE consultation_id=? AND topic_id=?",[successor.consultation_id,topicId])).n),1);
      await expect("/services/"+serviceId+"/archive",{archived:false},200,"PUT");
      await expect("/add_consultation",booking(0,0,date(38)),409); // archived topic
      await expect("/topics/"+topicId+"/archive",{archived:false},200,"PUT");
      await create(0,0,date(38));
      await expect("/services",undefined,200,"GET");
      await expect("/topics",undefined,200,"GET");
    });
    await t.test("participant status guards and real EJS pages", async () => {
      const idToGuard=await create(5,1,date(31));
      await expect("/clients/"+clients[5],{full_name:"Test client",phone:"0679000005",contact_method:"Телефон",registration_date:today,status:"На паузі"},409,"PUT");
      await expect("/specialists/"+specialists[1],{full_name:"Test specialist",specialization:"Test",education:"Test",experience_years:1,phone:"0678000001",status:"У відпустці"},409,"PUT");
      for(const url of ["/","/consultations?view=all","/clients/"+clients[5],"/add_consultation","/edit_consultation/"+idToGuard,"/add_payment","/add_payment?mode=refund","/payments","/consultations/"+idToGuard+"/reschedule"]) {
        await expect(url,undefined,200,"GET");
      }
    });
    await t.test("report periods, actual workload, unique topics and exact cross-period cash",async()=>{
      // Synthetic history: a January attempt transferred into a February
      // completed appointment, with January advance and February balance.
      const orig=await legacy(0,0,"2019-01-03T10:00","100.00","Перенесена",45);
      const held=await legacy(0,0,"2019-02-01T10:00","100.00","Проведена",45);
      await query("UPDATE Consultation SET reschedule_reason='Synthetic transfer' WHERE consultation_id=?",[orig]);
      await query("UPDATE Consultation SET rescheduled_from_id=? WHERE consultation_id=?",[orig,held]);
      const cancelled=await legacy(1,1,"2019-02-04T10:00","100.00","Скасована",60);
      await query("UPDATE Consultation SET cancel_reason='Synthetic cancellation' WHERE consultation_id=?",[cancelled]);
      const ns=await legacy(2,2,"2019-02-05T10:00","0.00","Неявка",60);
      const noService=(await query("INSERT INTO Consultation(client_id,specialist_id,consultation_date,status,agreed_price,agreed_duration_min) VALUES(?,?,'2019-02-28 23:59:59','Проведена',0,35)",[clients[3],specialists[3]])).insertId;
      const topic2=(await query("INSERT INTO Topic(topic_name) VALUES('Synthetic extra topic')")).insertId;
      for(const cid of [orig,held,cancelled,ns])await query("INSERT INTO ConsultationTopic(consultation_id,topic_id) VALUES(?,?),(?,?)",[cid,topicId,cid,topic2]);
      let n=0;
      for(const [cid,origin,pdate,amount,type] of [
        [held,orig,"2019-01-10","40.01","Передоплата"],
        [held,held,"2019-02-01","59.99","Оплата"],
        [cancelled,cancelled,"2019-02-02","20.50","Передоплата"],
        [cancelled,cancelled,"2019-03-01","10.25","Повернення"]
      ])await query("INSERT INTO Payment(consultation_id,origin_consultation_id,payment_date,amount,payment_method,payment_type,receipt_number) VALUES(?,?,?,?, 'Картка',?,?)",[cid,origin,pdate,amount,type,"S3-"+(++n)]);
      const p="/stats/specialists?startDate=2019-02-01&endDate=2019-02-28&granularity=day";
      const html=(await expect(p,undefined,200,"GET")).text;
      assert(html.includes("80.49")&&html.includes("0 год 45 хв")&&html.includes("0 год 35 хв"));
      const jan=(await expect("/stats/specialists?startDate=2019-01-01&endDate=2019-01-31",undefined,200,"GET")).text;
      assert(jan.includes("40.01"));
      const mar=(await expect("/stats/specialists?startDate=2019-03-01&endDate=2019-03-31",undefined,200,"GET")).text;
      assert(mar.includes("-10.25"));
      for(const url of [
        "/stats/services?startDate=2019-02-01&endDate=2019-02-28",
        "/stats/clients?startDate=2019-02-01&endDate=2019-02-28",
        "/stats/topics?startDate=2019-02-01&endDate=2019-02-28",
        "/reports","/reminders","/clients"
      ])await expect(url,undefined,200,"GET");
      const ctl=require("../controllers/statController");
      async function render(fn,query){let rendered;const res={status(){return this;},render(_view,data){rendered=data;}};
        await fn({query},res,err=>{throw err;});return rendered;}
      const feb={startDate:"2019-02-01",endDate:"2019-02-28"};
      const stats=await render(ctl.getSpecialistsStat,feb);
      assert.equal(stats.summary.consultations_held,2);assert.equal(stats.summary.duration_minutes,80);
      assert.equal(stats.summary.consultations_cancelled,1);assert.equal(stats.summary.consultations_no_show,1);
      assert.deepEqual(stats.cash,{income:"80.49",refunds:"0.00",net:"80.49"});
      const sj=await render(ctl.getSpecialistsStat,{startDate:"2019-01-01",endDate:"2019-01-31"});
      assert.equal(sj.summary.consultations_held,0);assert.equal(sj.summary.consultations_rescheduled,1);
      assert.equal(sj.cash.net,"40.01");
      const serviceStats=(await render(ctl.getServicesStat,feb)).stats;
      const sRow=serviceStats.find(r=>r.service_id===serviceId);
      assert.equal(Number(sRow.consultations_count),1);assert.equal(sRow.average_agreed_price,"100.00");
      assert.equal(Number(sRow.cancelled_percent),33.3);
      assert.equal(Number(serviceStats.find(r=>r.service_id===null).consultations_count),1);
      const topicStats=(await render(ctl.getTopicsStat,feb)).stats;
      for(const tid of [topicId,topic2])assert.equal(Number(topicStats.find(r=>r.topic_id===tid).consultations_count),1);
      const clientStats=(await render(ctl.getClientsStat,feb)).stats;
      const client=clientStats.find(r=>r.client_id===clients[1]);assert.equal(client.net_paid,"20.50");
      assert(Number(client.refund_total)>=10.25);
      const empty=await render(ctl.getSpecialistsStat,{startDate:"1800-01-01",endDate:"1800-01-02"});
      assert.deepEqual(empty.cash,{income:"0.00",refunds:"0.00",net:"0.00"});assert.equal(empty.summary.consultations_held,0);
      for(const url of ["/stats/topics?startDate=2019-02-29&endDate=2019-03-01","/stats/services?startDate=2019-03-01&endDate=2019-02-28","/stats/clients?startDate=2019-02-01","/stats/specialists?granularity=week","/reports/financial?from=2019-02-29&to=2019-03-01"])
        await expect(url,undefined,400,"GET");
      for(const url of ["/reports/financial?from=2019-02-01&to=2019-02-28","/reports/financial?from=1800-01-01&to=1800-01-02","/reports/client/"+clients[0]]){
        const res=await fetch(base+url,{headers:{Cookie:cookie}});
        assert.equal(res.status,200);assert.equal(res.headers.get("content-type"),"application/pdf");assert.equal(res.headers.get("cache-control"),"no-store");
        const pdf=Buffer.from(await res.arrayBuffer());assert(pdf.subarray(0,4).equals(Buffer.from("%PDF")));
      }
    });
    await t.test("reminder 0/1/2 scheduling, durable claim, revalidation, retries and uncertainty",async()=>{
      const svc=require("../services/reminderService"),stub=require("../services/senderStub");
      const {transaction}=require("../services/businessRules"),{lockExisting}=require("../services/bookingService");
      const {checkReminders}=require("../jobs/reminderJob");
      async function upcoming(minutes,ci,si){
        return (await query("INSERT INTO Consultation(client_id,specialist_id,consultation_date,status,agreed_price,agreed_duration_min) VALUES(?,?,DATE_ADD(NOW(),INTERVAL ? MINUTE),'Запланована',0,60)",[clients[ci],specialists[si],minutes])).insertId;
      }
      async function sync(cid){await transaction(async conn=>{await lockExisting(conn,cid);await svc.syncRemindersForConsultation(conn,cid);});}
      async function task(cid,type="За годину",channel="SMS",delivery="Очікує"){
        // Synthetic due task, produced using current SQL wall clock and message.
        return (await query(`INSERT INTO Reminder(consultation_id,reminder_type,channel,sent_time,scheduled_at,delivery_status,message_text)
          SELECT c.consultation_id,?,?,DATE_SUB(c.consultation_date,INTERVAL 1 HOUR),DATE_SUB(c.consultation_date,INTERVAL 1 HOUR),?,
          CONCAT('Нагадуємо про консультацію ',DATE_FORMAT(c.consultation_date,'%d.%m.%Y о %H:%i'),' (психолог ',sp.full_name,')')
          FROM Consultation c JOIN Specialist sp ON sp.specialist_id=c.specialist_id WHERE c.consultation_id=?`,[type,channel,delivery,cid])).insertId;
      }
      const c2=await upcoming(1800,0,0),c1=await upcoming(120,1,1),c0=await upcoming(25,2,2);
      for(const [cid,count] of [[c2,2],[c1,1],[c0,0]]){
        await sync(cid);assert.equal(Number((await row("SELECT COUNT(*) AS n FROM Reminder WHERE consultation_id=? AND dispatch_state='ready'",[cid])).n),count);
      }
      const beforeIds=await query("SELECT reminder_id FROM Reminder WHERE consultation_id=? ORDER BY reminder_id",[c2]);
      await expect("/consultations/"+c2+"/confirm",undefined,200);
      assert.deepEqual(await query("SELECT reminder_id FROM Reminder WHERE consultation_id=? ORDER BY reminder_id",[c2]),beforeIds);
      const due=await task(c0);
      let sends=0;const actualSend=stub.send;
      stub.send=async()=>{sends++;return {simulated:true};};
      try{
        const results=await Promise.all([svc.sendReminder(due,["Очікує"]),svc.sendReminder(due,["Очікує"]),checkReminders()]);
        assert.equal(sends,1);assert(results.slice(0,2).filter(x=>x.ok).length<=1);
        let done=await row("SELECT dispatch_state,delivery_status,attempt_count,simulated_at,scheduled_at FROM Reminder WHERE reminder_id=?",[due]);
        assert.equal(done.delivery_status,"Надіслано");assert.equal(done.attempt_count,1);assert(done.simulated_at&&done.scheduled_at);
        // Even a manually inserted duplicate ready task is not re-sent.
        const duplicate=await task(c0);assert.equal((await svc.sendReminder(duplicate,["Очікує"])).ok,false);assert.equal(sends,1);
        const cancel=await upcoming(26,3,3),cancelTask=await task(cancel);
        let claimed=await svc.claimReminder(cancelTask,["Очікує"]);assert(claimed.ok);
        await expect("/consultations/"+cancel+"/cancel",{reason:"After claim"},200);
        assert.equal((await svc.finishClaim(cancelTask,claimed.token)).ok,false);assert.equal(sends,1);
        const uncertain=await upcoming(28,4,0),uncertainTask=await task(uncertain);
        claimed=await svc.claimReminder(uncertainTask,["Очікує"]);assert(claimed.ok);
        await assert.rejects(svc.finishClaim(uncertainTask,claimed.token,async()=>{sends++;throw Error("synthetic crash after simulation");}));
        await query("UPDATE Reminder SET attempt_started_at=DATE_SUB(NOW(),INTERVAL 6 MINUTE) WHERE reminder_id=?",[uncertainTask]);
        await svc.recoverClaim(uncertainTask);
        assert.equal((await row("SELECT dispatch_state FROM Reminder WHERE reminder_id=?",[uncertainTask])).dispatch_state,"unknown");
        assert.equal((await svc.sendReminder(uncertainTask,["Очікує","Помилка"])).ok,false);assert.equal(sends,2);
        // A pre-send validation failure is the only automatically safe retry.
        await query("UPDATE Client SET contact_method='Email',email=NULL WHERE client_id=?",[clients[5]]);
        const failed=await upcoming(29,5,1),failedTask=await task(failed,"За годину","Email");
        const failedResult=await svc.sendReminder(failedTask,["Очікує"]);assert.equal(failedResult.statusCode,422);
        assert.equal((await row("SELECT delivery_status FROM Reminder WHERE reminder_id=?",[failedTask])).delivery_status,"Помилка");
        // Change same channel contact; force invalidates old failed version.
        await expect("/clients/"+clients[5],{full_name:"Test client",phone:"0679000005",email:"test@example.invalid",contact_method:"Email",registration_date:today,status:"Активний"},200,"PUT");
        assert.equal((await row("SELECT dispatch_state FROM Reminder WHERE reminder_id=?",[failedTask])).dispatch_state,"cancelled");
        await expect("/reminders/"+failedTask+"/retry",undefined,409);
        assert.equal(sends,2);
      }finally{stub.send=actualSend;}
      await expect("/reminders",undefined,200,"GET");
    });

    await t.test("calendar boundaries, safe prefills, scoped private notes and current/origin ledger",async ux=>{
      const calendarServiceId=(await query("INSERT INTO ServiceType(service_name,format,duration_min,price) VALUES('Calendar session','Онлайн',60,1000.00)")).insertId;
      const privateNote="QA_PRIVATE_NOTE_<draft>";
      const start=date(50,"23:30"),nextDay=day(51),conflictDate=date(51,"00:15");
      const overnight=await create(0,0,start,{service_id:String(calendarServiceId),notes:privateNote,meeting_place:"Synthetic private place"});
      const adjacent=await create(1,0,date(51,"00:30"),{service_id:String(calendarServiceId)});
      assert(adjacent>0);
      const released=await create(2,0,date(51,"09:00"),{service_id:String(calendarServiceId)});
      await expect("/consultations/"+released+"/cancel",{reason:"Synthetic private cancellation"},200);
      const calendarPath="/calendar?view=day&date="+nextDay+"&specialist_id="+specialists[0];
      const calendarHtml=(await expect(calendarPath,undefined,200,"GET")).text;
      assert(calendarHtml.includes("calendar-event")&&calendarHtml.includes("calendar-slot")&&calendarHtml.includes("Звільнені слоти"));
      assert(calendarHtml.includes("/consultations/"+overnight)&&calendarHtml.includes("/consultations/"+adjacent)&&!calendarHtml.includes(privateNote));
      assert(!calendarHtml.includes("Synthetic private place")&&!calendarHtml.includes("Synthetic private cancellation"));
      await expect("/calendar?view=week&date="+nextDay,undefined,200,"GET");
      for(const path of ["/calendar?date=2027-02-29","/calendar?view=month","/calendar?specialist_id=0","/calendar?specialist_id=999999","/calendar?specialist_id=1&specialist_id=2"])await expect(path,undefined,400,"GET");
      const inactive=(await query("INSERT INTO Specialist(full_name,specialization,education,experience_years,phone,status) VALUES('Inactive calendar specialist','Test','Test',1,'0678111111','Не працює')")).insertId;
      const inactiveHtml=(await expect("/calendar?date="+nextDay+"&specialist_id="+inactive,undefined,200,"GET")).text;
      assert(inactiveHtml.includes("Не працює")&&!inactiveHtml.includes('class="calendar-slot"'));
      const prefilled=(await expect("/add_consultation?specialist_id="+specialists[0]+"&consultation_date="+encodeURIComponent(conflictDate)+"&return_date="+nextDay+"&return_view=day",undefined,200,"GET")).text;
      assert(prefilled.includes('value="'+conflictDate+'"')&&prefilled.includes('name="return_date"')&&prefilled.includes('value="'+specialists[0]+'" selected'));
      const conflict=await expect("/add_consultation",booking(3,0,conflictDate,{service_id:String(calendarServiceId)}),409);
      assert.equal(conflict.json.field,"consultation_date");
      const invalid=await expect("/add_consultation",booking(3,0,date(51,"11:00"),{agreed_price:"x"}),400);assert.equal(invalid.json.field,"agreed_price");
      const response=await fetch(base+"/add_consultation",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/x-www-form-urlencoded"},redirect:"manual",body:new URLSearchParams(booking(3,0,conflictDate,{service_id:String(calendarServiceId),notes:"Retain draft on validation"}))});
      assert.equal(response.status,409);const nativeError=await response.text();
      assert(nativeError.includes("Retain draft on validation")&&nativeError.includes('aria-invalid="true"'));
      const created=await fetch(base+"/add_consultation",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/json"},redirect:"manual",body:JSON.stringify(booking(3,0,date(51,"10:00"),{service_id:String(calendarServiceId),return_date:nextDay,return_view:"day",return_specialist:String(specialists[0]),returnTo:"https://example.invalid"}))});
      assert.equal(created.status,302);assert(created.headers.get("location").startsWith("/calendar?"));
      const unsafe=await fetch(base+"/add_consultation",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/json"},redirect:"manual",body:JSON.stringify(booking(4,0,date(51,"11:00"),{service_id:String(calendarServiceId),return_date:"https://example.invalid",return_view:"day",returnTo:"https://example.invalid"}))});
      assert.equal(unsafe.status,302);assert.equal(unsafe.headers.get("location"),"/consultations");

      // One payment is reallocated to the successor; both origin and current
      // links are visible on the client ledger, with no duplicate payment.
      const orig=await create(0,1,date(52,"12:00"),{service_id:String(calendarServiceId)});
      const receipt="UX-LEDGER-ORIGIN";
      await expect("/add_payment",payment(orig,"125.25","Передоплата",receipt),201);
      await expect("/consultations/"+orig+"/reschedule",{new_consultation_date:date(53,"12:00"),reason:"Synthetic transfer"},302);
      const successor=(await row("SELECT consultation_id FROM Consultation WHERE rescheduled_from_id=?",[orig])).consultation_id;
      const list=(await expect("/consultations?view=all",undefined,200,"GET")).text;
      const card=(await expect("/clients/"+clients[0],undefined,200,"GET")).text;
      const detail=(await expect("/consultations/"+overnight,undefined,200,"GET")).text;
      assert(!list.includes("QA_PRIVATE_NOTE_")&&!card.includes("QA_PRIVATE_NOTE_")&&!calendarHtml.includes("QA_PRIVATE_NOTE_"));
      assert(detail.includes("QA_PRIVATE_NOTE_&lt;draft&gt;")&&!detail.includes("QA_PRIVATE_NOTE_<draft>"));
      assert.equal(card.split(receipt).length,2);assert(card.includes("/consultations/"+orig)&&card.includes("/consultations/"+successor));
      const sourceDetail=(await expect("/consultations/"+orig,undefined,200,"GET")).text;
      assert(sourceDetail.includes("не входять у цей баланс")&&sourceDetail.includes(receipt));
      assert((await expect("/consultations/"+successor,undefined,200,"GET")).text.includes(receipt));
      await expect("/consultations/2147483647",undefined,404,"GET");
      // Browser test uses only this already verified synthetic instance.
      if(process.env.UX_BROWSER_TEST==="1"){
        const cancelFixture=await create(5,2,date(54,"12:00"),{service_id:String(calendarServiceId)});
        await expect("/add_payment",payment(cancelFixture,"75.00","Передоплата"),201);
        await ux.test("real Edge desktop/tablet/mobile, PSF DOM identity and retained form errors",async()=>{
          await require("./uxBrowser").runBrowser({base,cookie,day:nextDay,calendarPath,clientId:clients[0],specialistId:specialists[0],serviceId:calendarServiceId,otherClientId:clients[5],conflictDate,detailId:overnight,receipt,privateNote,cancelFixture});
          assert.equal((await cRow(cancelFixture)).status,"Скасована");
          assert.equal(await net(cancelFixture),"75.00");
        });
      }
    });
  } finally {
    if (server) await new Promise(resolve=>server.close(resolve));
    if (closePool) await closePool();
    await db.end();
  }
});
