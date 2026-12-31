"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),crypto=require("node:crypto");
const mysql=require("mysql2/promise");
const cli=require("../scripts/seed-defense-fixtures");
const f=require("../database/fixtures/defense2027");
const isolated=process.env.BUSINESS_TEST_ISOLATED==="1";

test("DEMO27 append-only import against isolated seeded MySQL",{skip:!isolated&&"Requires private MySQL runner",timeout:120000},async t=>{
  const database="Psychologist_demo",port=Number(process.env.DB_PORT),dir=path.resolve(process.env.BUSINESS_TEST_DATADIR||"");
  assert.equal(process.env.DB_HOST,"127.0.0.1");assert(port>0&&port!==3306&&port!==33060);
  assert(dir.toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase()+path.sep));
  assert(path.basename(path.dirname(dir)).startsWith("psychologist-step2-"));
  const db=await mysql.createConnection({host:"127.0.0.1",port,database,user:process.env.DB_USER,password:process.env.DB_PASSWORD,
    charset:"utf8mb4",dateStrings:true,multipleStatements:true});
  const q=async(sql,args=[]) => (await db.query(sql,args))[0],one=async(sql,args=[]) => (await q(sql,args))[0];
  const baseArgs=["--database",database,"--isolated-test"];
  const check=cli.settings([...baseArgs,"--check"]),apply=cli.settings([...baseArgs,"--apply","--backup-confirmed","--writers-stopped"]);
  let server,closePool;
  try{
    await cli.assertTarget(q,check);await cli.assertSchema(q);
    const tables=["Client","Specialist","ServiceType","Topic","Consultation","ConsultationTopic","Payment","Reminder"];
    for(const table of tables)assert.equal(Number((await one("SELECT COUNT(*) AS n FROM "+table)).n),0,"Expected private empty seed schema");
    // Session-local SQL clock ONLY on the verified private connection.
    await q("SET timestamp=UNIX_TIMESTAMP('2026-12-31 16:00:00')");
    assert.equal((await one("SELECT DATE_FORMAT(NOW(),'%Y-%m-%d %H:%i:%s') AS now")).now,"2026-12-31 16:00:00");
    const seed=fs.readFileSync(path.join(__dirname,"../database/seed.demo.sql"),"utf8");
    const [beforeRoutine,rest]=seed.split("DELIMITER $$"),[routine,afterRoutine]=rest.split("DELIMITER ;");
    assert(beforeRoutine&&routine.trim().endsWith("$$")&&afterRoutine);
    const runSeed=async()=>{
      await q(beforeRoutine);await q(routine.trim().slice(0,-2));await q(afterRoutine);
    };
    await t.test("corrected original empty seed respects pre-start payment",async()=>{
      await runSeed();
      assert.equal(Number((await one("SELECT COUNT(*) AS n FROM Consultation")).n),15);
      const invalid=await one(`SELECT COUNT(*) AS n FROM Consultation c LEFT JOIN
        (SELECT consultation_id,SUM(CASE WHEN payment_type='Повернення' THEN -amount ELSE amount END) AS net,MAX(payment_date) AS last_pay,COUNT(*) AS n FROM Payment GROUP BY consultation_id) p ON p.consultation_id=c.consultation_id
        WHERE c.status IN ('Проведена','Неявка') AND (COALESCE(p.net,0)<>c.agreed_price OR (c.agreed_price=0 AND COALESCE(p.n,0)<>0) OR (c.agreed_price>0 AND p.last_pay>=DATE(c.consultation_date)))`);
      assert.equal(Number(invalid.n),0);
      assert.equal(Number((await one("SELECT COUNT(*) AS n FROM Reminder WHERE INSTR(message_text,CHAR(10))>0")).n),
        Number((await one("SELECT COUNT(*) AS n FROM Reminder")).n));
      const original=await cli.snapshot(q);
      await assert.rejects(runSeed(),/Seed requires an empty Psychologist_demo database/);
      await q("DROP PROCEDURE IF EXISTS Psychologist_demo.seed_psychologist_demo_001");
      assert.deepEqual(await cli.snapshot(q),original);
    });
    const original=await cli.snapshot(q);
    const counters=()=>q("SELECT TABLE_NAME,AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME");
    let ready;
    await t.test("genuinely read-only preflight and refusal of partial marker",async()=>{
      const auto=await counters();
      ready=await cli.runFixture(db,check);assert.equal(ready.state,"ready");
      assert.equal(ready.planned.consultations,55);assert.equal(ready.planned.clients,10);
      assert.deepEqual(await counters(),auto);assert.deepEqual(await cli.snapshot(q),original);
      const p=f.clients[0],fake=(await q("INSERT INTO Client(last_name,first_name,phone,email,contact_method,status) VALUES(?,?,?,?,?,?)",
        [p.last_name,p.first_name,p.phone,p.email,p.contact_method,p.status])).insertId;
      const partial=await cli.snapshot(q);
      await assert.rejects(cli.runFixture(db,check),/markers already exist/);
      await assert.rejects(cli.runFixture(db,apply),/markers already exist/);
      assert.deepEqual(await cli.snapshot(q),partial);
      await q("DELETE FROM Client WHERE client_id=?",[fake]);assert.deepEqual(await cli.snapshot(q),original);
    });
    await t.test("forced mid-payment failure rolls back the complete data cohort",async()=>{
      await q(`CREATE TRIGGER trg_DEMO27_test_rollback BEFORE INSERT ON Payment FOR EACH ROW BEGIN
        IF NEW.receipt_number='D27-D02-1' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic fixture rollback test'; END IF; END`);
      try{await assert.rejects(cli.runFixture(db,apply),/Synthetic fixture rollback test/);}finally{await q("DROP TRIGGER trg_DEMO27_test_rollback");}
      assert.deepEqual(await cli.snapshot(q),original);
      assert.equal((await cli.runFixture(db,check)).state,"ready");
    });
    let applied;
    await t.test("one apply, complete FK/ledger/topic/reminder set, exact preservation and replay no-op",async()=>{
      applied=await cli.runFixture(db,apply);assert.equal(applied.state,"added");
      assert.equal(applied.originalRowsPreserved,true);assert.deepEqual(applied.added,ready.planned);
      assert.equal(applied.after.Consultation,70);assert.equal(applied.after.Client,17);
      const after=await cli.snapshot(q);
      cli.assertPreserved(original,after,{Client:10,Consultation:55,Payment:applied.added.payments,Reminder:applied.added.reminders,ConsultationTopic:applied.added.topicLinks});
      assert.equal((await cli.runFixture(db,check)).state,"already-present");
      assert.equal((await cli.runFixture(db,apply)).state,"already-present");
      assert.deepEqual(await cli.snapshot(q),after);
      const first=applied.examples.D01;await q("UPDATE Consultation SET notes='Synthetic changed note' WHERE consultation_id=?",[first]);
      const changed=await cli.snapshot(q);
      await assert.rejects(cli.runFixture(db,apply),/markers already exist/);assert.deepEqual(await cli.snapshot(q),changed);
      await q("UPDATE Consultation SET notes=? WHERE consultation_id=?",[f.markerSpecs[0].note,first]);
      assert.deepEqual(await cli.snapshot(q),after);
      await q("SET timestamp=UNIX_TIMESTAMP('2027-02-02 12:00:00')");
      assert.equal((await cli.runFixture(db,apply)).state,"already-present");
      await q("SET timestamp=0");
    });

    await t.test("explicit offline demonstration repair: stale plan, atomic failure, exact correction, replay",async()=>{
      const repair=require("../scripts/repair-demo-consultations"),sql=require("../services/reportingSql");
      const parent=path.dirname(dir),planPath=path.join(parent,"private-demo-repair-plan.json");
      const base=[...baseArgs,"--plan",planPath];
      const checkSettings=repair.settings([...base,"--check"]);
      const applySettings=repair.settings([...base,"--apply","--demo-confirmed","--backup-confirmed","--writers-stopped"]);
      const client=(await one("SELECT client_id FROM Client ORDER BY client_id LIMIT 1")).client_id;
      const specialist=(await one("SELECT specialist_id FROM Specialist ORDER BY specialist_id LIMIT 1")).specialist_id;
      const topic=(await one("SELECT topic_id FROM Topic ORDER BY topic_id LIMIT 1")).topic_id;
      const ids=[];
      try{
        const insert=async(date,status,price)=>{
          const r=await q("INSERT INTO Consultation(client_id,specialist_id,consultation_date,status,agreed_price,agreed_duration_min,notes) VALUES(?,?,?,?,?,50,?)",
            [client,specialist,date,status,price,"Synthetic repair note preserved"]);
          ids.push(r.insertId);await q("INSERT INTO ConsultationTopic(consultation_id,topic_id) VALUES(?,?)",[r.insertId,topic]);return r.insertId;
        };
        const first=await insert("2026-10-11 13:15:00","Проведена","1200.00");
        const second=await insert("2026-10-12 13:15:00","Проведена","1200.00");
        const orphan=await insert("2026-10-13 13:15:00","Перенесена","600.00");
        await q("INSERT INTO Payment(consultation_id,payment_date,amount,payment_method,payment_type,receipt_number) VALUES(?,'2026-10-10','300.00','Картка','Передоплата','DEMO-REPAIR-TEST')",[orphan]);
        const before=await cli.snapshot(q);
        const firstRows=await q("SELECT * FROM Consultation WHERE consultation_id IN (?) ORDER BY consultation_id",[ids]);
        const previewSettings=repair.settings([...base,"--check","--ids",ids.join(","),"--demo-confirmed"]);
        const preview=await repair.runRepair(db,previewSettings);
        assert.equal(preview.state,"ready");assert.deepEqual(preview.plan.candidates.map(c=>c.id),ids);
        assert.equal(Number(preview.before.anomalies),3);
        assert.deepEqual(await cli.snapshot(q),before);
        await assert.rejects(repair.runRepair(db,{...previewSettings,ids:[first,second,applied.examples.D01].sort((a,b)=>a-b)}),/Exact selected IDs/);
        const bad=structuredClone(preview.plan);
        bad.candidates[0].cancelReason="Fake";
        await assert.rejects(repair.runRepair(db,applySettings,bad),/Unsupported candidate/);
        await q("UPDATE Consultation SET notes='Synthetic stale plan' WHERE consultation_id=?",[first]);
        const stale=await cli.snapshot(q);
        await assert.rejects(repair.runRepair(db,applySettings,preview.plan),/differs from approved plan/);
        assert.deepEqual(await cli.snapshot(q),stale);
        await q("UPDATE Consultation SET notes='Synthetic repair note preserved' WHERE consultation_id=?",[first]);
        assert.deepEqual(await cli.snapshot(q),before);
        await q("CREATE TRIGGER trg_demo_repair_test_rollback BEFORE UPDATE ON Consultation FOR EACH ROW BEGIN IF NEW.consultation_id="+second+" THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic correction failure'; END IF; END");
        try{
          await assert.rejects(repair.runRepair(db,applySettings,preview.plan),/Synthetic correction failure/);
        }finally{await q("DROP TRIGGER trg_demo_repair_test_rollback");}
        assert.deepEqual(await cli.snapshot(q),before,"All status updates rolled back");
        const state=await repair.runRepair(db,checkSettings,preview.plan);assert.equal(state.state,"ready");
        const repaired=await repair.runRepair(db,applySettings,preview.plan);
        assert.equal(repaired.state,"corrected");assert.equal(repaired.changed,3);
        assert.equal(Number(repaired.after.anomalies),0);assert.equal(repaired.before.net,repaired.after.net);
        assert.equal(repaired.before.refund_due,repaired.after.refund_due);
        const after=await cli.snapshot(q);
        for(const [table,map] of Object.entries(before)){
          assert.equal(after[table].size,map.size);
          for(const [key,digest] of map){
            if(table==="Consultation"&&ids.includes(Number(key)))assert.notEqual(after[table].get(key),digest);
            else assert.equal(after[table].get(key),digest);
          }
        }
        const corrected=await q("SELECT * FROM Consultation WHERE consultation_id IN (?) ORDER BY consultation_id",[ids]);
        assert.deepEqual(corrected,firstRows.map(c=>({...c,status:"Скасована",cancel_reason:c.consultation_id===orphan?repair.ORPHAN_REASON:repair.UNPAID_REASON,active_slot:null})));
        const orphanRefund=await one("SELECT "+sql.REFUND+" AS refundable FROM Consultation c "+sql.LEDGER_JOIN+" WHERE c.consultation_id=?",[orphan]);
        assert.equal(orphanRefund.refundable,"300.00");
        assert.equal((await repair.runRepair(db,checkSettings,preview.plan)).state,"already-corrected");
        assert.equal((await repair.runRepair(db,applySettings,preview.plan)).state,"already-corrected");
        assert.deepEqual(await cli.snapshot(q),after,"Repeat is exactly a no-op");
      }finally{
        // Only the three deliberately added synthetic consultation rows.
        if(ids.length){await q("DELETE FROM ConsultationTopic WHERE consultation_id IN (?)",[ids]);await q("DELETE FROM Payment WHERE consultation_id IN (?)",[ids]);await q("DELETE FROM Consultation WHERE consultation_id IN (?)",[ids]);}
      }
    });

    // The usual application routes and PDF export consume the real fixture.
    // HTTP connections use actual MySQL time; verify only while the intended
    // calendar is still relevant, never fake the user's machine clock.
    const real=(await one("SELECT DATE_FORMAT(CURDATE(),'%Y-%m-%d') AS d")).d;
    if(real>="2026-12-31"&&real<="2027-01-31"){
      await t.test("real app routes render imported records, calendar, statistics and PDF",async()=>{
        Object.assign(process.env,{DB_NAME:database,PSYCHOLOGIST_SKIP_DOTENV:"1",REMINDER_JOB:"off",NODE_ENV:"test",HOST:"127.0.0.1",APP_ORIGIN:"",TRUST_PROXY:"",
          SESSION_SECRET:crypto.randomBytes(32).toString("hex"),ADMIN_LOGIN:"defense-test"});
        const password=crypto.randomBytes(16).toString("hex"),salt=crypto.randomBytes(16).toString("hex");
        process.env.ADMIN_PASSWORD_HASH="scrypt$"+salt+"$"+crypto.scryptSync(password,Buffer.from(salt,"hex"),64).toString("hex");
        const app=require("../index");closePool=require("../db/connection").closePool;
        server=await new Promise(resolve=>{const listening=app.listen(0,"127.0.0.1",()=>resolve(listening));});
        const base="http://127.0.0.1:"+server.address().port;
        const loginPage=await fetch(base+"/login",{redirect:"manual"});assert.equal(loginPage.status,200);
        const html=await loginPage.text(),csrf=/<meta name="csrf-token" content="([0-9a-f]{64})">/.exec(html)[1];
        const login=await fetch(base+"/login",{method:"POST",redirect:"manual",headers:{Cookie:loginPage.headers.get("set-cookie").split(";")[0],"Content-Type":"application/x-www-form-urlencoded"},
          body:new URLSearchParams({login:"defense-test",password,_csrf:csrf})});
        assert.equal(login.status,302);const cookie=login.headers.get("set-cookie").split(";")[0];
        const headers={Cookie:cookie};
        for(const [url,needle] of [["/","Головна"],["/clients","Климчук"],["/consultations?view=all","31.03.2027"],
          ["/consultations?view=past","Климчук"],["/consultations?view=cancelled","Не оплачено вчасно"],
          ["/consultations/"+applied.examples.D13,"Потребує відмітки"],["/calendar?date=2027-03-31&view=day","Климчук"],
          ["/payments","D27-D01-1"],["/reminders","демо"],["/stats/specialists?startDate=2026-12-01&endDate=2027-03-31","Статистика"],
          ["/stats/clients?startDate=2026-12-01&endDate=2027-03-31","Климчук"],["/stats/services?startDate=2026-12-01&endDate=2027-03-31","Статистика"],
          ["/stats/topics?startDate=2026-12-01&endDate=2027-03-31","Статистика"],["/reports","Звіти"]]){
          const response=await fetch(base+url,{headers,redirect:"manual"});assert.equal(response.status,200,url);
          const text=await response.text();assert(text.includes(needle),url+" should contain "+needle);
        }
        const report=await fetch(base+"/reports/financial?from=2026-12-01&to=2027-03-31",{headers,redirect:"manual"});
        assert.equal(report.status,200);assert.equal(Buffer.from(await report.arrayBuffer()).subarray(0,4).toString(),"%PDF");
      });
    }
  }finally{
    if(server)await new Promise(resolve=>server.close(resolve));
    if(closePool)await closePool();
    await db.end();
  }
});

