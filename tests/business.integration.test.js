"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const mysql = require("mysql2/promise");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const isolated = process.env.BUSINESS_TEST_ISOLATED === "1";

test("HTTP consultation, booking and payment invariants on isolated MySQL", { skip: !isolated && "Requires an explicitly isolated MySQL test instance (README)", timeout: 180000 }, async t => {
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
    process.env.HOST="127.0.0.1";process.env.APP_ORIGIN="";process.env.TRUST_PROXY="";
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
      "INSERT INTO Client(last_name,first_name,phone,contact_method,status) VALUES(?,?,?,'Телефон','Активний')",
      ["Test","client " + String.fromCharCode(65+i),"06790000" + String(i).padStart(2,"0")])).insertId);
    for (let i=0; i<4; i++) specialists.push((await query(
      "INSERT INTO Specialist(last_name,first_name,specialization,education,experience_years,phone,status) VALUES(?,?,'Test','Test',1,?,'Працює')",
      ["Test","specialist " + String.fromCharCode(65+i),"06780000" + String(i).padStart(2,"0")])).insertId);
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
    function csrfFrom(html){const m=/<meta name="csrf-token" content="([0-9a-f]{64})">/.exec(html);assert(m,"Page CSRF token missing");return m[1];}
    async function anonymousSession(){
      const page=await fetch(base+"/login",{redirect:"manual"});assert.equal(page.status,200);
      const html=await page.text(),csrf=csrfFrom(html),cookie=page.headers.get("set-cookie").split(";")[0];
      assert(html.includes('name="_csrf" value="'+csrf+'"'));
      assert.equal(page.headers.get("cache-control"),"no-store");
      return {csrf,cookie};
    }
    async function newLogin(){
      const anon=await anonymousSession();
      const login=await fetch(base+"/login",{method:"POST",redirect:"manual",headers:{Cookie:anon.cookie,"Content-Type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({login:"step2-test",password,next:"/consultations",_csrf:anon.csrf})});
      assert.equal(login.status,302);
      const cookie=login.headers.get("set-cookie").split(";")[0];assert.notEqual(cookie,anon.cookie);
      const page=await fetch(base+"/consultations",{headers:{Cookie:cookie},redirect:"manual"});
      assert.equal(page.status,200);const csrf=csrfFrom(await page.text());assert.notEqual(csrf,anon.csrf);
      return {cookie,csrf,anon};
    }
    const session=await newLogin(),{cookie,csrf}=session;
    const request = async (url, body, method = "POST", asForm = false) => {
      const headers = asForm ? {Cookie:cookie} : {Cookie:cookie,Accept:"application/json"};
      if(!["GET","HEAD","OPTIONS"].includes(method))headers["X-CSRF-Token"]=csrf;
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
    // Artificial time progression only in a verified isolated fixture.
    async function moveFixture(cid,start) {
      const result=await query("UPDATE Consultation SET consultation_date=? WHERE consultation_id=?",
        [start.replace("T"," "),cid]);
      assert.equal(result.affectedRows,1);
    }
    async function legacy(ci,si,start,price="1000.00",status="Запланована",duration=50) {
      return (await query("INSERT INTO Consultation(client_id,specialist_id,service_id,consultation_date,status,agreed_price,agreed_duration_min,cancel_reason) VALUES(?,?,?,?,?,?,?,?)",
        [clients[ci],specialists[si],serviceId,start.replace("T"," "),status,price,duration,status==="Скасована"?"Synthetic cancellation":null])).insertId;
    }

    await t.test("future payment balances exclude closed and already-started records while reconciliation stays accessible",async()=>{
      const ids=[];
      async function fixture(ci,si,start,price,status="Запланована"){
        const cid=await legacy(ci,si,start,price,status);ids.push(cid);return cid;
      }
      const ctl=require("../controllers/dashboardController"),statCtl=require("../controllers/statController");
      async function render(fn,request={}){let value;const res={status(){return this;},render(_view,data){value=data;}};
        await fn(request,res,err=>{throw err;});return value;}
      const dashboard=async()=>render(ctl.getDashboard);
      const html=async url=>(await expect(url,undefined,200,"GET")).text;
      const stats=async()=>render(statCtl.getClientsStat,{query:{startDate:day(-1),endDate:day(1)}});
      const rail=page=>page.match(/<dl class="dashboard-finance-rail mb-0">([\s\S]*?)<\/dl>/)?.[1];
      const rowHtml=(page,id)=>page.match(new RegExp('<tr[^>]+data-consultation-id="'+id+'"[\\s\\S]*?<\\/tr>'))?.[0];
      const insertPayment=(cid,amount,type)=>query("INSERT INTO Payment(consultation_id,payment_date,amount,payment_method,payment_type,receipt_number) VALUES(?,?,?,'Картка',?,?)",
        [cid,today,amount,type,"FINANCE-QA-"+(++receiptCount)]);
      try{
        const empty=await dashboard();assert.deepEqual(empty.finance,{future_due_total:"0.00",refund_total:"0.00"});
        const partial=await fixture(0,0,date(2),"100.37");
        await insertPayment(partial,"20.25","Передоплата");
        await fixture(0,1,date(3),"10.02","Підтверджена");
        const old=await fixture(0,0,date(-50),"999.89","Проведена");
        const cancelled=await fixture(0,1,date(-51),"100.00","Скасована");
        await insertPayment(cancelled,"77.77","Передоплата");await insertPayment(cancelled,"7.07","Повернення");
        await fixture(1,1,date(5),"0.00");
        const paid=await fixture(1,2,date(6),"19.99");
        await insertPayment(paid,"19.99","Передоплата");
        const negative=await fixture(1,2,date(7),"44.44");
        await insertPayment(negative,"0.01","Повернення");
        const excess=await fixture(1,2,date(8),"50.00");
        await insertPayment(excess,"70.00","Передоплата");
        // Exercise the start boundary before the HTTP middleware reconciles it.
        const atStart=(await row("SELECT DATE_FORMAT(NOW(),'%Y-%m-%dT%H:%i:%s') AS dt")).dt;
        const started=await fixture(2,2,atStart,"123.45");
        await insertPayment(started,"5.02","Передоплата");
        const overduePaid=await fixture(2,2,date(-48),"25.25");
        await insertPayment(overduePaid,"25.25","Передоплата");
        const transfer=await fixture(3,3,date(-47),"25.00","Перенесена");
        await insertPayment(transfer,"2.22","Передоплата");

        assert.deepEqual((await dashboard()).finance,{future_due_total:"90.14",refund_total:"92.92"});
        const paymentBefore=await query("SELECT * FROM Payment ORDER BY payment_id");
        const page=await html("/");
        const values=rail(page);assert(values);
        assert.equal((values.match(/<dt>/g)||[]).length,2);
        assert(values.includes("До сплати за майбутні консультації")&&values.includes("90.14")&&values.includes("97.94"));
        assert(!values.includes("999.89")&&!page.includes("Історичні борги")&&!values.includes("Записів для звірки"));
        assert(page.includes('href="/stats/clients"')&&page.includes('data-ui-action="complete-consultation" data-id="'+overduePaid+'"'));
        assert.equal((await cRow(started)).status,"Скасована");
        assert.deepEqual(await query("SELECT * FROM Payment ORDER BY payment_id"),paymentBefore,"Reading operational balances must not alter payment history");
        assert.equal((await cRow(old)).status,"Проведена");assert.equal(await net(old),"0.00");

        const s=(await stats()).stats,client=s.find(c=>c.client_id===clients[0]);
        assert.equal(client.future_due_total,"90.14");assert.equal(client.due_total,"1090.03");assert.equal(client.debt,"999.89");
        assert.equal(client.refund_total,"70.70");assert.equal(Number(client.anomaly_count),1);
        assert.equal(s.find(c=>c.client_id===clients[1]).future_due_total,"0.00");
        assert.equal(s.find(c=>c.client_id===clients[5]).future_due_total,"0.00");
        const clientsPage=await html("/clients"),profile=await html("/clients/"+clients[0]),statPage=await html("/stats/clients");
        assert(clientsPage.includes("До сплати за майбутні")&&clientsPage.includes('data-v="90.14"')&&!clientsPage.includes(">Борг<"));
        assert(profile.includes("До сплати за майбутні")&&profile.includes("90.14 грн")&&profile.includes("999.89")&&profile.includes("Потрібна звірка"));
        assert(!profile.includes("історичний борг"));
        assert(statPage.includes("До сплати за майбутні, грн")&&!statPage.includes("З них борг")&&statPage.includes('href="/clients/'+clients[0]+'"'));
        const statTable=statPage.match(/<thead>([\s\S]*?)<\/thead>/)?.[1];assert.equal((statTable.match(/<th\b/g)||[]).length,8);assert(!statTable.includes("Звірка"));
        for(const view of ["review","debt"]){
          const legacyLink=await fetch(base+"/consultations?view="+view,{headers:{Cookie:cookie},redirect:"manual"});
          assert.equal(legacyLink.status,302);assert.equal(legacyLink.headers.get("location"),"/consultations?view=all");
        }
        const all=await html("/consultations?view=all");
        const navigation=all.match(/<nav class="view-tabs"[\s\S]*?<\/nav>/)?.[0];
        assert(navigation&&!navigation.includes("Потребують звірки")&&!navigation.includes("З боргом")&&!navigation.includes("view=review")&&!navigation.includes("view=debt"));
        for(const i of [old,negative,excess,transfer])assert(rowHtml(all,i)?.includes("Потрібна звірка"));
        const oldRow=rowHtml(all,old);
        assert(oldRow&&oldRow.includes('data-psf-due="0.00"')&&oldRow.includes("999.89 грн")&&oldRow.includes("Несплачено")&&oldRow.includes("Потрібна звірка"));
        const detail=await html("/consultations/"+old);assert(detail.includes("Несплачений залишок")&&detail.includes("999.89 грн")&&detail.includes("Потрібна звірка"));
        const payForm=await html("/add_payment?consultation_id="+old);assert(payForm.includes('value="'+old+'"')&&payForm.includes("999.89"));
        // Legacy settlement remains available through the usual authorized route.
        await expect("/add_payment",payment(old,"999.89"),201);assert.equal(await net(old),"999.89");
        assert(!rowHtml(await html("/consultations?view=all"),old).includes("Потрібна звірка"));
        assert.deepEqual((await dashboard()).finance,{future_due_total:"90.14",refund_total:"97.94"});
      } finally {
        // Only these synthetic fixtures, on the already verified disposable DB.
        if(ids.length){
          await query("DELETE FROM Reminder WHERE consultation_id IN (?)",[ids]);
          await query("DELETE FROM ConsultationTopic WHERE consultation_id IN (?)",[ids]);
          await query("DELETE FROM Payment WHERE consultation_id IN (?)",[ids]);
          await query("DELETE FROM Consultation WHERE consultation_id IN (?)",[ids]);
        }
      }
    });

    await t.test("CSRF, session rotation, origin/header guards and request limits",async()=>{
      const tables=["Client","Specialist","ServiceType","Consultation","Topic","ConsultationTopic","Payment","Reminder"];
      async function digest(){const h=crypto.createHash("sha256");for(const table of tables){h.update(JSON.stringify(await query("SELECT * FROM "+table+" ORDER BY 1,2")));}return h.digest("hex");}
      const before=await digest();
      const p1=await fetch(base+"/clients",{headers:{Cookie:cookie}}),p2=await fetch(base+"/calendar",{headers:{Cookie:cookie}});
      const html1=await p1.text(),html2=await p2.text();
      assert.equal(csrfFrom(html1),csrf);assert.equal(csrfFrom(html2),csrf);
      assert.equal(p1.headers.get("cache-control"),"no-store");assert.equal(p1.headers.get("x-content-type-options"),"nosniff");
      assert.equal(p1.headers.get("x-frame-options"),"DENY");assert.equal(p1.headers.get("x-powered-by"),null);
      const csp=p1.headers.get("content-security-policy");assert(csp.includes("script-src-attr 'none'")&&csp.includes("frame-ancestors 'none'"));
      assert(!csp.split(";").find(d=>d.trim().startsWith("script-src ")).includes("'unsafe-inline'"));
      assert.notEqual(csp,p2.headers.get("content-security-policy"),"CSP nonce must change per response");
      async function unsafe(method,url,sessionCookie,token,body,headers={}){
        return fetch(base+url,{method,redirect:"manual",headers:{...(sessionCookie?{Cookie:sessionCookie}:{}),...(token===undefined?{}:{"X-CSRF-Token":token}),...(body===undefined?{}:{"Content-Type":"application/json"}),...headers},...(body===undefined?{}:{body})});
      }
      const wrong="0".repeat(64),existingClient=clients[0],existingSpecialist=specialists[0];
      const ops=[["POST","/add_client"],["PUT","/clients/"+existingClient],["DELETE","/clients/"+existingClient],
        ["POST","/add_specialist"],["PUT","/specialists/"+existingSpecialist],["DELETE","/specialists/"+existingSpecialist],
        ["POST","/add_service"],["PUT","/services/"+serviceId],["PUT","/services/"+serviceId+"/archive"],["DELETE","/services/"+serviceId],
        ["POST","/add_topic"],["PUT","/topics/"+topicId],["PUT","/topics/"+topicId+"/archive"],["DELETE","/topics/"+topicId],
        ["POST","/add_consultation"],["PUT","/consultations/1"],["DELETE","/consultations/1"],["POST","/consultations/1/confirm"],
        ["POST","/consultations/1/complete"],["POST","/consultations/1/no-show"],["POST","/consultations/1/cancel"],["POST","/consultations/1/reschedule"],
        ["POST","/add_payment"],["PUT","/payments/1"],["DELETE","/payments/1"],["POST","/reminders/1/retry"],["POST","/logout"]];
      for(const [method,url] of ops){
        assert.equal((await unsafe(method,url,cookie,undefined,"{}")).status,403,method+" "+url+" missing token");
        assert.equal((await unsafe(method,url,cookie,wrong,"{}")).status,403,method+" "+url+" invalid token");
        assert.equal((await unsafe(method,url,null,csrf,"{}")).status,401,method+" "+url+" anonymous");
      }
      const op="/clients/"+existingClient;
      for(const [hdr,body] of [
        [{"Origin":"https://attacker.invalid"},"{}"],[{"Origin":"http://127.0.0.1:3000"},"{}"],
        [{"Sec-Fetch-Site":"cross-site"},"{}"],[{"Sec-Fetch-Site":"same-site"},"{}"],
        [{},JSON.stringify({_csrf:wrong})],[{},JSON.stringify({_csrf:[csrf]})]
      ])assert.equal((await unsafe("DELETE",op,cookie,csrf,body,hdr)).status,403);
      assert.equal((await unsafe("DELETE",op+"?_csrf="+csrf,cookie,undefined,"{}")).status,403);
      const duplicateToken=new URLSearchParams();duplicateToken.append("_csrf",csrf);duplicateToken.append("_csrf",csrf);
      assert.equal((await unsafe("DELETE",op,cookie,undefined,duplicateToken.toString(),{"Content-Type":"application/x-www-form-urlencoded"})).status,403);
      assert.equal((await unsafe("DELETE",op,session.anon.cookie,session.anon.csrf,"{}")).status,401);
      assert.equal((await unsafe("DELETE",op,cookie,session.anon.csrf,"{}")).status,403);
      // Anonymous login must be supplied with its own stable pre-auth token.
      const anon=await anonymousSession();
      const form=new URLSearchParams({login:"step2-test",password,next:"/consultations"}).toString();
      assert.equal((await unsafe("POST","/login",anon.cookie,undefined,form,{"Content-Type":"application/x-www-form-urlencoded"})).status,403);
      assert.equal((await unsafe("POST","/login",anon.cookie,wrong,form,{"Content-Type":"application/x-www-form-urlencoded"})).status,403);
      assert.equal((await unsafe("POST","/login",anon.cookie,anon.csrf,form,{"Content-Type":"application/x-www-form-urlencoded","Origin":"https://attacker.invalid"})).status,403);
      const alias=await fetch(base+"/LOGIN/",{headers:{Cookie:anon.cookie}});assert.equal(alias.status,200);assert.equal(csrfFrom(await alias.text()),anon.csrf);
      // Request parser does not expose a raw body or internal parser stack.
      const malformed=await unsafe("POST","/add_client",cookie,csrf,'{"phone":"QA_PRIVATE_PARSER');
      assert.equal(malformed.status,400);assert(!(await malformed.text()).includes("QA_PRIVATE_PARSER"));
      assert.equal((await unsafe("POST","/add_client",cookie,csrf,JSON.stringify({name:"x".repeat(70000)}))).status,413);
      assert.equal((await unsafe("POST","/add_client",cookie,csrf,"text",{"Content-Type":"text/plain"})).status,415);
      assert.equal((await unsafe("POST","/add_client",cookie,csrf,"[]")).status,400);
      assert.equal((await unsafe("POST","/add_client",cookie,csrf,'{"__proto__":{}}')).status,400);
      const params=Array.from({length:513},(_,i)=>"f"+i+"=1").join("&");
      assert.equal((await unsafe("POST","/add_client",cookie,csrf,params,{"Content-Type":"application/x-www-form-urlencoded"})).status,413);
      // A separate natural login/logout session, not the primary fixture session.
      const parallel=await newLogin();
      const logoutCross=await unsafe("POST","/logout",parallel.cookie,parallel.csrf,"{}",{"Origin":"https://attacker.invalid"});
      assert.equal(logoutCross.status,403);
      const validLogout=new URLSearchParams({_csrf:parallel.csrf}).toString();
      const out=await unsafe("POST","/logout",parallel.cookie,undefined,validLogout,{"Content-Type":"application/x-www-form-urlencoded"});
      assert.equal(out.status,302);assert.equal(out.headers.get("location"),"/login");
      assert.equal((await unsafe("DELETE",op,parallel.cookie,parallel.csrf,"{}")).status,401);
      assert.equal(await digest(),before,"Rejected security requests changed DB");
    });

    await t.test("strict direct CRUD validation, safe canonical contacts, no-op and absent IDs",async()=>{
      const clientBase={last_name:"Synthetic",first_name:"validation client",phone:"+380 (67)1234567",email:"Alias+tag@EXAMPLE.invalid",birth_date:"2000-01-01",
        registration_date:today,gender:"Інше",contact_method:"Email",status:"Активний",contact_source:"Synthetic"};
      for(const [patch,field] of [
        [{last_name:"  "},"last_name"],[{first_name:""}, "first_name"],[{first_name:"Name1"},"first_name"],[{last_name:"ʼ"},"last_name"],[{first_name:"ʼName"},"first_name"],[{patronymic:"AʼʼB"},"patronymic"],[{patronymic:"<script>"},"patronymic"],[{phone:"067)1234567"},"phone"],[{email:""},"email"],
        [{email:"a?bcc=x@example.invalid"},"email"],[{birth_date:day(1)},"birth_date"],[{registration_date:day(1)},"registration_date"],
        [{birth_date:"2020-01-01",registration_date:"2019-12-31"},"registration_date"],[{gender:["Інше"]},"gender"]
      ]){const r=await expect("/add_client",{...clientBase,...patch},400);assert.equal(r.json.field,field);}
      const native=await fetch(base+"/add_topic",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/x-www-form-urlencoded"},redirect:"manual",
        body:new URLSearchParams({_csrf:csrf,topic_name:"  ",category:"Retain draft category",description:"Retain draft note"})});
      assert.equal(native.status,400);assert((await native.text()).includes("Retain draft category"));
      // Direct SQL cannot bypass the name shape or set the derived display.
      await assert.rejects(query("INSERT INTO Client(last_name,first_name,phone,contact_method,status) VALUES(' ','Test','0679999999','Телефон','Активний')"),/check constraint/i);
      await assert.rejects(query("INSERT INTO Specialist(last_name,first_name,specialization,education,experience_years,phone,status) VALUES('Test','9','Test','Test',1,'0679999999','Працює')"),/check constraint/i);
      await assert.rejects(query("UPDATE Client SET full_name='Wrong independent value' WHERE client_id=?",[clients[0]]),/generated column/i);
      const oldPayload=await expect("/add_client",{...clientBase,last_name:undefined,first_name:undefined,full_name:"Old single field"},400);
      assert.equal(oldPayload.json.field,"last_name");
      const draft=await fetch(base+"/add_client",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/x-www-form-urlencoded"},redirect:"manual",
        body:new URLSearchParams({_csrf:csrf,...clientBase,last_name:"",first_name:"Retain draft given name"})});
      assert.equal(draft.status,400);assert((await draft.text()).includes("Retain draft given name"));
      const unicode={...clientBase,last_name:"ОʼКоннор",first_name:"Жан-Люк",patronymic:"Іванович"};
      await expect("/add_client",unicode,302);
      const unicodeRow=await row("SELECT client_id,last_name,first_name,patronymic,full_name FROM Client WHERE last_name=?",[unicode.last_name]);
      assert.equal(unicodeRow.last_name,unicode.last_name);assert.equal(unicodeRow.full_name,"ОʼКоннор Жан-Люк Іванович");
      await expect("/clients/"+unicodeRow.client_id,undefined,200,"DELETE");
      await expect("/add_client",clientBase,302);
      const client=await row("SELECT client_id,phone,email FROM Client WHERE full_name=?",["Synthetic validation client"]);
      assert.equal(client.phone,"+380671234567");assert.equal(client.email,"Alias+tag@example.invalid");
      const cid=client.client_id;
      for(const [patch,field] of [[{birth_date:day(1)},"birth_date"],[{registration_date:day(1)},"registration_date"],[{birth_date:"2020-01-01",registration_date:"2019-12-31"},"registration_date"]]){
        const r=await expect("/clients/"+cid,{...clientBase,...patch},400,"PUT");assert.equal(r.json.field,field);
      }
      await expect("/clients/"+cid,clientBase,200,"PUT"); // identical/no-op still exists
      await expect("/add_client",clientBase,302); // duplicate names are different people
      const sameNames=await query("SELECT client_id FROM Client WHERE full_name=? ORDER BY client_id",["Synthetic validation client"]);
      assert.equal(sameNames.length,2);assert.notEqual(sameNames[0].client_id,sameNames[1].client_id);
      await expect("/clients/"+sameNames[1].client_id,undefined,200,"DELETE");
      await expect("/add_client",{...clientBase,first_name:"shared family contact"},302);
      const duplicate=await row("SELECT client_id FROM Client WHERE full_name='Synthetic shared family contact'");
      const card=(await expect("/clients/"+cid,undefined,200,"GET")).text;assert(card.includes("спільні контакти дозволені"));
      assert(!card.includes("Synthetic shared family contact"));
      await expect("/clients/"+cid+"junk",undefined,400,"DELETE");
      assert((await row("SELECT client_id FROM Client WHERE client_id=?",[cid])));
      await expect("/clients/"+duplicate.client_id,undefined,200,"DELETE");
      await expect("/clients/"+cid,undefined,200,"DELETE");
      await expect("/clients/"+cid,undefined,404,"DELETE");
      await expect("/clients/"+cid,clientBase,404,"PUT");

      const specialistBase={last_name:"  Synthetic ",first_name:" strict  specialist  ",specialization:"Test",education:"Test",experience_years:"0",phone:"+380 (67)1234567",email:"Alias+tag@example.invalid",status:"Працює"};
      for(const [patch,field] of [[{last_name:" "},"last_name"],[{first_name:"\nName"},"first_name"],[{last_name:"Aʼ"},"last_name"],[{first_name:"AʼʼB"},"first_name"],[{patronymic:123},"patronymic"],[{specialization:""},"specialization"],[{education:"x".repeat(256)},"education"],[{experience_years:"1e2"},"experience_years"],[{experience_years:"0x10"},"experience_years"],[{phone:"123"},"phone"],[{email:"bad"},"email"]]){
        const r=await expect("/add_specialist",{...specialistBase,...patch},400);assert.equal(r.json.field,field);
      }
      const specialistDraft=await fetch(base+"/add_specialist",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/x-www-form-urlencoded"},redirect:"manual",
        body:new URLSearchParams({_csrf:csrf,...specialistBase,first_name:"",last_name:"Retain specialist draft"})});
      assert.equal(specialistDraft.status,400);assert((await specialistDraft.text()).includes("Retain specialist draft"));
      await expect("/add_specialist",specialistBase,302);
      const sp=await row("SELECT specialist_id,full_name,phone FROM Specialist WHERE full_name='Synthetic strict specialist'");
      assert.equal(sp.phone,"+380671234567");await expect("/specialists/"+sp.specialist_id,specialistBase,200,"PUT");
      await expect("/specialists/"+sp.specialist_id+"junk",undefined,400,"DELETE");
      await expect("/specialists/"+sp.specialist_id,undefined,200,"DELETE");
      await expect("/specialists/"+sp.specialist_id,undefined,404,"DELETE");
      await expect("/specialists/"+sp.specialist_id,specialistBase,404,"PUT");

      const serviceBase={service_name:"  Synthetic strict service  ",format:"Онлайн",duration_min:"60",price:"0.00",description:"line 1\nline 2"};
      for(const [patch,field] of [[{duration_min:"1e2"},"duration_min"],[{duration_min:"0x10"},"duration_min"],[{price:"1.234"},"price"],[{price:"1e2"},"price"],[{service_name:""},"service_name"]]){
        const r=await expect("/add_service",{...serviceBase,...patch},400);assert.equal(r.json.field,field);
      }
      await expect("/add_service",serviceBase,302);await expect("/add_service",serviceBase,409);
      const sv=await row("SELECT service_id,price,description FROM ServiceType WHERE service_name='Synthetic strict service'");
      assert.equal(sv.price,"0.00");assert.equal(sv.description,"line 1\nline 2");
      await expect("/services/"+sv.service_id,serviceBase,200,"PUT");await expect("/services/"+sv.service_id+"junk",serviceBase,400,"PUT");
      await expect("/services/"+sv.service_id,undefined,200,"DELETE");await expect("/services/"+sv.service_id,undefined,404,"DELETE");
      await expect("/services/"+sv.service_id,serviceBase,404,"PUT");

      const topicBase={topic_name:"  Synthetic strict topic  ",category:"Test",description:"line 1\nline 2"};
      for(const [patch,field] of [[{topic_name:" "},"topic_name"],[{category:"x".repeat(101)},"category"],[{description:"x".repeat(4001)},"description"]]){
        const r=await expect("/add_topic",{...topicBase,...patch},400);assert.equal(r.json.field,field);
      }
      await expect("/add_topic",topicBase,302);await expect("/add_topic",topicBase,409);
      const topic=await row("SELECT topic_id,description FROM Topic WHERE topic_name='Synthetic strict topic'");
      assert.equal(topic.description,"line 1\nline 2");await expect("/topics/"+topic.topic_id,topicBase,200,"PUT");
      await expect("/topics/"+topic.topic_id+"junk",undefined,400,"DELETE");
      await expect("/topics/"+topic.topic_id,undefined,200,"DELETE");await expect("/topics/"+topic.topic_id,undefined,404,"DELETE");
      await expect("/topics/"+topic.topic_id,topicBase,404,"PUT");
      await expect("/edit_payment/2147483647",undefined,404,"GET");
      await expect("/payments/2147483647",{},404,"PUT");await expect("/payments/2147483647",undefined,404,"DELETE");
      await expect("/add_payment?mode=bad",undefined,400,"GET");
      const consultBefore=Number((await row("SELECT COUNT(*) AS n FROM Consultation")).n);
      const invalidTopic=await expect("/add_consultation",booking(0,0,date(70),{topic_ids:[topicId,2147483647]}),404);
      assert.equal(invalidTopic.json.field,"topic_ids");
      await expect("/add_consultation",booking(0,0,date(70),{topic_ids:[topicId,"junk"]}),400);
      assert.equal(Number((await row("SELECT COUNT(*) AS n FROM Consultation")).n),consultBefore);
      const validId=await create(0,0,date(71),{notes:"Allowed first line\nAllowed second line",meeting_place:"Synthetic"});
      assert.equal((await cRow(validId)).notes,"Allowed first line\nAllowed second line");
      await expect("/consultations/"+validId+"/cancel",{reason:"First line\nSecond line"},200);
      assert.equal((await cRow(validId)).cancel_reason,"First line\nSecond line");
      const draftPaymentConsultation=await create(1,1,date(72),{agreed_price:"100.00"});
      const draftReceipt="NATIVE-DRAFT-RECEIPT";
      const nativePayment=await fetch(base+"/add_payment",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/x-www-form-urlencoded"},redirect:"manual",
        body:new URLSearchParams({_csrf:csrf,consultation_id:String(draftPaymentConsultation),payment_date:today,amount:"101.01",payment_method:"Картка",payment_type:"Оплата",receipt_number:draftReceipt})});
      assert.equal(nativePayment.status,409);
      const paymentHtml=await nativePayment.text();
      assert(paymentHtml.includes('value="'+draftReceipt+'"'),"Native receipt must be retained");
      assert(paymentHtml.includes('value="101.01"'),"Native amount must be retained");
      assert(paymentHtml.includes('value="Картка" selected'),"Native method must be retained");
      assert(new RegExp('name="payment_date"[^>]*value="'+today+'"').test(paymentHtml),"Native payment date must be retained");
      assert.equal(Number((await row("SELECT COUNT(*) AS n FROM Payment WHERE receipt_number=?",[draftReceipt])).n),0);
      const conflict=await create(2,1,date(73));
      const draftReason="Retain native reason\nsecond line";
      const nativeTransfer=await fetch(base+"/consultations/"+draftPaymentConsultation+"/reschedule",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/x-www-form-urlencoded"},redirect:"manual",
        body:new URLSearchParams({_csrf:csrf,new_consultation_date:date(73),reason:draftReason})});
      assert.equal(nativeTransfer.status,409);const transferHtml=await nativeTransfer.text();
      assert(transferHtml.includes(date(73))&&transferHtml.includes(draftReason));
      assert.equal((await cRow(draftPaymentConsultation)).status,"Запланована");
      assert.equal(Number((await row("SELECT COUNT(*) AS n FROM Consultation WHERE rescheduled_from_id=?",[draftPaymentConsultation])).n),0);
      assert(conflict>0);
    });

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
      const cid=await create(5,3,date(110),{agreed_price:"1000.00"});
      await expect("/consultations/"+cid+"/complete",undefined,409);
      await expect("/add_payment",payment(cid,"400"),201);
      await expect("/consultations/"+cid+"/complete",undefined,409);
      await expect("/add_payment",payment(cid,"600"),201);
      await expect("/consultations/"+cid+"/complete",undefined,409);
      await moveFixture(cid,date(-1));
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
      const ns=await create(3,3,date(111),{agreed_price:"100.00"});
      await expect("/add_payment",payment(ns,"100"),201);
      await moveFixture(ns,date(-4));
      const response=await expect("/consultations/"+ns+"/no-show",undefined,200);
      assert.equal(response.json.pendingRefund,"100.00");
      assert.equal((await cRow(ns)).status,"Неявка");
      await expect("/add_payment",payment(ns,"100","Повернення"),201);
    });

    await t.test("racing complete/refund and cancel/payment cannot create incoherent ledger", async () => {
      const cid=await create(4,2,date(112));
      await expect("/add_payment",payment(cid,"1000"),201);
      await moveFixture(cid,date(-5));
      let result=await Promise.all([request("/consultations/"+cid+"/complete"),request("/add_payment",payment(cid,"100","Повернення"))]);
      assert.deepEqual(result.map(r=>r.status),[200,409]);
      assert.equal((await cRow(cid)).status,"Проведена");
      assert.equal(Number(await net(cid)),1000);
      const upcoming=await create(3,3,date(30));
      result=await Promise.all([request("/consultations/"+upcoming+"/cancel",{reason:"Concurrent cancellation"}),request("/add_payment",payment(upcoming,"250","Передоплата"))]);
      assert.equal(result[0].status,200);
      assert([201,409].includes(result[1].status));
      assert.equal((await cRow(upcoming)).status,"Скасована");
      assert.equal(Number(await net(upcoming)),Number(result[0].json.pendingRefund));
    });

    await t.test("strict start cutoff, lazy and periodic recovery, no fake payment or lost history", async () => {
      const consultations=require("../services/consultationService");
      const {recordPayment}=require("../services/paymentService");
      const {reconcilePaymentDeadlines,CANCEL_REASON}=require("../services/paymentDeadlineService");
      const {checkPaymentDeadlines}=require("../jobs/paymentDeadlineJob");
      const syntheticPaymentCount=async cid=>Number((await row("SELECT COUNT(*) AS n FROM Payment WHERE consultation_id=?",[cid])).n);
      const deadlineStatus=async cid=>{const c=await cRow(cid);assert.equal(c.status,"Скасована");assert.equal(c.cancel_reason,CANCEL_REASON);};
      const readyReminderCount=async cid=>Number((await row("SELECT COUNT(*) AS n FROM Reminder WHERE consultation_id=? AND delivery_status IN ('Очікує','Помилка') AND dispatch_state IN ('ready','claimed')",[cid])).n);
      const expired=await create(0,0,date(113));
      assert(await readyReminderCount(expired)>0);
      // The meeting has only just started: do not wait until its end.
      const justStarted=(await row("SELECT DATE_FORMAT(NOW(),'%Y-%m-%dT%H:%i:%s') AS dt")).dt;
      await moveFixture(expired,justStarted);
      // Direct service call bypasses request middleware and scheduler, and a
      // backdated receipt cannot bypass the actual registration deadline.
      await assert.rejects(recordPayment({...payment(expired,"1000"),payment_date:day(-1)}),/не оплачено вчасно/);
      await deadlineStatus(expired);
      assert.equal(await syntheticPaymentCount(expired),0);
      assert.equal(await readyReminderCount(expired),0);
      await assert.rejects(consultations.complete(expired),/не оплачено вчасно/);
      await assert.rejects(consultations.noShow(expired),/не оплачено вчасно/);
      await expect("/add_payment?consultation_id="+expired,undefined,409,"GET");

      // A late submission waiting on an owner lock must not use the wall
      // clock from request arrival. The actual decision is after the lock.
      const cutoff=(await row("SELECT DATE_FORMAT(DATE_ADD(NOW(),INTERVAL 4 SECOND),'%Y-%m-%dT%H:%i:%s') AS dt")).dt;
      const waiting=await legacy(4,1,cutoff,"100.00");
      let waitingResult;
      await db.beginTransaction();
      try {
        await query("SELECT specialist_id FROM Specialist WHERE specialist_id=? FOR UPDATE",[specialists[1]]);
        assert((await row("SELECT DATE_FORMAT(NOW(),'%Y-%m-%dT%H:%i:%s') AS dt")).dt<cutoff);
        waitingResult=recordPayment(payment(waiting,"100")).then(v=>({ok:true,v}),e=>({ok:false,e}));
        await query("DO SLEEP(4.2)");
        assert((await row("SELECT DATE_FORMAT(NOW(),'%Y-%m-%dT%H:%i:%s') AS dt")).dt>=cutoff);
        await db.commit();
      } catch(error) { await db.rollback(); throw error; }
      const lateResult=await waitingResult;
      assert(!lateResult.ok&&lateResult.e.statusCode===409);await deadlineStatus(waiting);
      assert.equal(await syntheticPaymentCount(waiting),0);

      // A new booking checks a stale, occupied interval after the original
      // appointment's cutoff, rolls its own transaction back, then
      // reconciles and retries without ignoring the overlap or nesting locks.
      const staleTimes=await row("SELECT DATE_FORMAT(DATE_SUB(NOW(),INTERVAL 1 MINUTE),'%Y-%m-%dT%H:%i:%s') AS stale_dt,DATE_FORMAT(DATE_ADD(NOW(),INTERVAL 20 MINUTE),'%Y-%m-%dT%H:%i:%s') AS future_dt");
      const staleSlot=await legacy(0,0,staleTimes.stale_dt,"100.00","Запланована",90);
      const replacement=await consultations.create(booking(5,0,staleTimes.future_dt));
      await deadlineStatus(staleSlot);assert.equal((await cRow(replacement)).status,"Запланована");
      assert.equal(await syntheticPaymentCount(staleSlot),0);
      // The new fixture is unpaid, future and has only unsent reminders; it
      // can be removed normally to avoid interfering with later UI fixtures.
      await consultations.remove(replacement);

      const partial=await create(1,1,date(114));
      await expect("/consultations/"+partial+"/confirm",undefined,200);
      const advance=payment(partial,"350.25","Передоплата");
      const advanceResult=await recordPayment(advance);
      await moveFixture(partial,date(-21));
      // Repeating a successfully recorded receipt remains idempotent while
      // the underpaid appointment itself is cancelled.
      const duplicate=await recordPayment(advance);
      assert.equal(duplicate.paymentId,advanceResult.paymentId);assert.equal(duplicate.alreadyRecorded,true);
      await deadlineStatus(partial);
      assert.equal(await net(partial),"350.25");assert.equal(await syntheticPaymentCount(partial),1);
      const cancelledDetail=(await expect("/consultations/"+partial,undefined,200,"GET")).text;
      assert(cancelledDetail.includes(CANCEL_REASON)&&cancelledDetail.includes("350.25")&&cancelledDetail.includes("До повернення"));
      await expect("/add_payment?mode=refund&consultation_id="+partial,undefined,200,"GET");
      await expect("/add_payment",payment(partial,"350.26","Повернення"),409);
      await expect("/add_payment",payment(partial,"100.25","Повернення"),201);
      assert.equal(await net(partial),"250.00");assert.equal(await syntheticPaymentCount(partial),2);
      await expect("/add_payment",payment(partial,"250.00","Повернення"),201);
      assert.equal(await net(partial),"0.00");assert.equal(await syntheticPaymentCount(partial),3);

      const full=await create(2,2,date(115));
      await expect("/add_payment",payment(full,"1000"),201);
      await moveFixture(full,date(-22));
      await assert.rejects(recordPayment(payment(full,"0.01","Повернення")),/повернення/i);
      const paidDetail=(await expect("/consultations/"+full,undefined,200,"GET")).text;
      assert(paidDetail.includes('data-ui-action="complete-consultation"'));
      assert(!paidDetail.includes('/add_payment?consultation_id='+full));
      assert.equal((await cRow(full)).status,"Запланована");
      assert.equal(await net(full),"1000.00");
      await expect("/consultations/"+full+"/complete",undefined,200);

      const free=await legacy(3,3,date(-23),"0.00");
      await expect("/consultations/"+free+"/complete",undefined,200);
      assert.equal(await syntheticPaymentCount(free),0);

      const reduced=await create(4,0,date(116));
      await expect("/add_payment",payment(reduced,"400","Передоплата"),201);
      await expect("/consultations/"+reduced,booking(4,0,date(116),{agreed_price:"400.00"}),200,"PUT");
      await moveFixture(reduced,date(-24));
      await expect("/consultations/"+reduced+"/complete",undefined,200);

      // Legacy negative and excess amounts demand a review, not a new
      // automatic decision. A completed debt also remains historical.
      const negative=await legacy(0,1,date(-25),"100.00");
      const excess=await legacy(1,2,date(-26),"100.00");
      const heldDebt=await legacy(2,3,date(-27),"100.00","Проведена");
      await query("INSERT INTO Payment(consultation_id,payment_date,amount,payment_method,payment_type,receipt_number) VALUES(?,?,10,'Готівка','Повернення','DEADLINE-NEGATIVE'),(?,?,150,'Готівка','Оплата','DEADLINE-EXCESS')",[negative,day(-25),excess,day(-26)]);
      const afterFailure=await legacy(3,0,date(-28),"100.00");
      // Simulate persistence failure for one candidate in the private test DB.
      // Job must fail safely and a later page refresh must recover.
      await query("CREATE TRIGGER test_deadline_failure BEFORE UPDATE ON Consultation FOR EACH ROW BEGIN IF NEW.consultation_id="+Number(afterFailure)+" THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic deadline failure'; END IF; END");
      try { assert.equal(await checkPaymentDeadlines(),null);assert.equal((await cRow(afterFailure)).status,"Запланована"); }
      finally { await query("DROP TRIGGER test_deadline_failure"); }
      await expect("/consultations?view=cancelled",undefined,200,"GET");
      await deadlineStatus(afterFailure);
      const pre=await legacy(4,1,date(-29),"100.00","Підтверджена");
      assert.equal((await checkPaymentDeadlines()).closed,1);
      await deadlineStatus(pre);
      assert.equal((await reconcilePaymentDeadlines({drain:true})).closed,0);

      // Concurrent scheduler, late payment and no-show serialize on the
      // same record. No action may earn a payment or overwrite the reason.
      const race=await create(5,2,date(117));
      await moveFixture(race,date(-31));
      const result=await Promise.allSettled([reconcilePaymentDeadlines({drain:true}),recordPayment(payment(race,"1000")),
        consultations.noShow(race)]);
      assert.equal(result[0].status,"fulfilled");assert.equal(result[1].status,"rejected");assert.equal(result[2].status,"rejected");
      await deadlineStatus(race);assert.equal(await syntheticPaymentCount(race),0);

      // Exercise more rows than the 100-record request limit. All fixtures
      // are synthetic, private and disjoint from the other test periods.
      async function deadlineBatch(offset) {
        const ids=[];
        for(let i=0;i<101;i++)ids.push(await legacy(5,3,date(offset-i),"100.00"));
        return ids;
      }
      const batch=await deadlineBatch(-300);
      const countBatchClosed=async ids=>Number((await row("SELECT COUNT(*) AS n FROM Consultation WHERE consultation_id IN (?) AND status='Скасована' AND cancel_reason=?",[ids,CANCEL_REASON])).n);
      await expect("/consultations?view=cancelled",undefined,503,"GET");
      assert.equal(await countBatchClosed(batch),100);
      await expect("/consultations?view=cancelled",undefined,200,"GET");
      assert.equal(await countBatchClosed(batch),101);
      // Test-only cleanup, never against a working DB or through ordinary CRUD.
      await query("DELETE FROM Consultation WHERE consultation_id IN (?)",[batch]);
      // Startup really catches up more than one batch before listen;
      // child inherits ONLY the verified private test DB and uses port 0.
      const atStartup=await deadlineBatch(-450);
      const {spawn}=require("node:child_process");
      const child=spawn(process.execPath,[path.join(__dirname,"..","index.js")],{env:{...process.env,PORT:"0",REMINDER_JOB:"off"},windowsHide:true,stdio:["ignore","pipe","pipe"]});
      try {
        await new Promise((resolve,reject)=>{
          const timeout=setTimeout(()=>reject(new Error("Private deadline startup timeout")),15000);
          let out="";
          child.stdout.on("data",b=>{out+=b.toString();if(out.includes("Сервер запущено")){clearTimeout(timeout);resolve();}});
          child.once("error",err=>{clearTimeout(timeout);reject(err);});
          child.once("exit",code=>{clearTimeout(timeout);reject(new Error("Private deadline startup exited "+code));});
        });
        assert.equal(await countBatchClosed(atStartup),101);
        assert.equal(Number((await row("SELECT COUNT(*) AS n FROM Payment WHERE consultation_id IN (?)",[atStartup])).n),0);
      } finally {
        if(child.exitCode===null){const exited=new Promise(resolve=>child.once("exit",resolve));child.kill();await exited;}
      }
      await query("DELETE FROM Consultation WHERE consultation_id IN (?)",[atStartup]);
      assert.equal((await cRow(negative)).status,"Запланована");assert.equal(await net(negative),"-10.00");
      assert.equal((await cRow(excess)).status,"Запланована");assert.equal(await net(excess),"150.00");
      assert.equal((await cRow(heldDebt)).status,"Проведена");assert.equal(await net(heldDebt),"0.00");
      await expect("/add_payment",payment(heldDebt,"100"),201);
      assert.equal(await net(heldDebt),"100.00");
      // Refund only the valid excess of a started record, never the agreed price.
      await expect("/add_payment",payment(excess,"50","Повернення"),201);
      await expect("/add_payment",payment(excess,"0.01","Повернення"),409);
      assert.equal(await net(excess),"100.00");
      await expect("/consultations/"+excess+"/complete",undefined,200);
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
      await expect("/clients/"+clients[5],{last_name:"Test",first_name:"client F",phone:"0679000005",contact_method:"Телефон",registration_date:today,status:"На паузі"},409,"PUT");
      await expect("/specialists/"+specialists[1],{last_name:"Test",first_name:"specialist B",specialization:"Test",education:"Test",experience_years:1,phone:"0678000001",status:"У відпустці"},409,"PUT");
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
        await expect("/clients/"+clients[5],{last_name:"Test",first_name:"client F",phone:"0679000005",email:"test@example.invalid",contact_method:"Email",registration_date:today,status:"Активний"},200,"PUT");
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
      const inactive=(await query("INSERT INTO Specialist(last_name,first_name,specialization,education,experience_years,phone,status) VALUES('Inactive','calendar specialist','Test','Test',1,'0678111111','Не працює')")).insertId;
      const inactiveHtml=(await expect("/calendar?date="+nextDay+"&specialist_id="+inactive,undefined,200,"GET")).text;
      assert(inactiveHtml.includes("Не працює")&&!inactiveHtml.includes('class="calendar-slot"'));
      const prefilled=(await expect("/add_consultation?specialist_id="+specialists[0]+"&consultation_date="+encodeURIComponent(conflictDate)+"&return_date="+nextDay+"&return_view=day",undefined,200,"GET")).text;
      assert(prefilled.includes('value="'+conflictDate+'"')&&prefilled.includes('name="return_date"')&&prefilled.includes('value="'+specialists[0]+'" selected'));
      const conflict=await expect("/add_consultation",booking(3,0,conflictDate,{service_id:String(calendarServiceId)}),409);
      assert.equal(conflict.json.field,"consultation_date");
      const invalid=await expect("/add_consultation",booking(3,0,date(51,"11:00"),{agreed_price:"x"}),400);assert.equal(invalid.json.field,"agreed_price");
      const response=await fetch(base+"/add_consultation",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/x-www-form-urlencoded","X-CSRF-Token":csrf},redirect:"manual",body:new URLSearchParams(booking(3,0,conflictDate,{service_id:String(calendarServiceId),notes:"Retain draft on validation"}))});
      assert.equal(response.status,409);const nativeError=await response.text();
      assert(nativeError.includes("Retain draft on validation")&&nativeError.includes('aria-invalid="true"'));
      const created=await fetch(base+"/add_consultation",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/json","X-CSRF-Token":csrf},redirect:"manual",body:JSON.stringify(booking(3,0,date(51,"10:00"),{service_id:String(calendarServiceId),return_date:nextDay,return_view:"day",return_specialist:String(specialists[0]),returnTo:"https://example.invalid"}))});
      assert.equal(created.status,302);assert(created.headers.get("location").startsWith("/calendar?"));
      const unsafe=await fetch(base+"/add_consultation",{method:"POST",headers:{Cookie:cookie,"Content-Type":"application/json","X-CSRF-Token":csrf},redirect:"manual",body:JSON.stringify(booking(4,0,date(51,"11:00"),{service_id:String(calendarServiceId),return_date:"https://example.invalid",return_view:"day",returnTo:"https://example.invalid"}))});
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
      // Both general entry points require an explicit consultation and amount.
      // Contextual prefill and native rejection drafts retain the old contract.
      const beforePayments=await query("SELECT * FROM Payment ORDER BY payment_id");
      for(const mode of ["payment","refund"]){
        const form=(await expect("/add_payment?mode="+mode,undefined,200,"GET")).text;
        assert(form.includes('<option value="" selected>Оберіть консультацію</option>'));
        assert(/id="paymentAmount"[^>]*value=""/.test(form),"Generic form must not prefill an amount");
        const missing=await expect("/add_payment",{...payment(successor,"1.23",mode==="refund"?"Повернення":"Оплата"),consultation_id:""},400);
        assert.equal(missing.json.field,"consultation_id");
      }
      const contextual=(await expect("/add_payment?consultation_id="+successor,undefined,200,"GET")).text;
      assert(/id="paymentAmount"[^>]*value="874.75"/.test(contextual),"Contextual amount must remain prefilled");
      assert.deepEqual(await query("SELECT * FROM Payment ORDER BY payment_id"),beforePayments);

      // Historical edge cases on the verified private database only. The
      // actual amount stays positive in storage and a cross-client origin is
      // deliberately NOT exposed as a clickable source.
      const journalCurrent=await legacy(0,0,"2018-03-03T10:00","100.00","Скасована");
      const journalForeign=await legacy(1,1,"2018-03-04T10:00","100.00","Скасована");
      const journalFixtures={journalCurrent,journalForeign,orig,successor};
      journalFixtures.mismatch=(await query("INSERT INTO Payment(consultation_id,origin_consultation_id,payment_date,amount,payment_method,payment_type,receipt_number) VALUES(?,?,'2018-03-05',20.25,'Картка','Передоплата','UX-JOURNAL-MISMATCH')",[journalCurrent,journalForeign])).insertId;
      journalFixtures.unknown=(await query("INSERT INTO Payment(consultation_id,payment_date,amount,payment_method,payment_type,receipt_number) VALUES(?,'2018-03-05',15.50,'Переказ','Оплата','UX-JOURNAL-UNKNOWN')",[journalCurrent])).insertId;
      await query("UPDATE Payment SET origin_consultation_id=NULL WHERE payment_id=?",[journalFixtures.unknown]);
      journalFixtures.refund=(await query("INSERT INTO Payment(consultation_id,payment_date,amount,payment_method,payment_type,receipt_number) VALUES(?,'2018-03-06',10.25,'Готівка','Повернення','UX-JOURNAL-REFUND')",[journalCurrent])).insertId;
      journalFixtures.message="Synthetic reminder "+ "VeryLongPreview ".repeat(14)+"<QA_MESSAGE_END>";
      journalFixtures.legacyReminder=(await query("INSERT INTO Reminder(consultation_id,reminder_type,channel,sent_time,delivery_status,message_text) VALUES(?,'За добу','Telegram','2018-03-02 10:00','Надіслано',?)",[journalCurrent,journalFixtures.message])).insertId;
      journalFixtures.uncertainReminder=(await query("INSERT INTO Reminder(consultation_id,reminder_type,channel,sent_time,scheduled_at,attempt_started_at,attempt_count,delivery_status,dispatch_state,message_text) VALUES(?,'За годину','Email','2018-03-03 09:00','2018-03-03 09:00','2018-03-03 09:01',2,'Помилка','unknown','Synthetic uncertain')",[journalCurrent])).insertId;
      const ledgerPage=(await expect("/payments",undefined,200,"GET")).text;
      assert(ledgerPage.includes("Потрібна звірка зв'язку")&&ledgerPage.includes("Історичний платіж")&&ledgerPage.includes("−10.25"));
      const remindersPage=(await expect("/reminders",undefined,200,"GET")).text;
      assert(remindersPage.includes("План/факт не підтверджено")&&remindersPage.includes("Старий «Надіслано»")&&remindersPage.includes("&lt;QA_MESSAGE_END&gt;")&&!remindersPage.includes("<QA_MESSAGE_END>"));
      assert.equal((await row("SELECT amount FROM Payment WHERE payment_id=?",[journalFixtures.refund])).amount,"10.25");
      // Browser test uses only this already verified synthetic instance.
      if(process.env.UX_BROWSER_TEST==="1"){
        const cancelFixture=await create(5,2,date(54,"12:00"),{service_id:String(calendarServiceId)});
        await expect("/add_payment",payment(cancelFixture,"75.00","Передоплата"),201);
        const securityFixtures={
          confirm:await create(0,0,date(75),{service_id:String(calendarServiceId)}),
          complete:await legacy(1,1,date(-12),"0.00"),
          noShow:await legacy(2,2,date(-13),"0.00"),
          remove:await create(3,3,date(76),{service_id:String(calendarServiceId)}),
          service:(await query("INSERT INTO ServiceType(service_name,format,duration_min,price) VALUES('Browser security service','Онлайн',60,100)")).insertId,
          topic:(await query("INSERT INTO Topic(topic_name) VALUES('Browser security topic')")).insertId,
          specialist:(await query("INSERT INTO Specialist(last_name,first_name,specialization,education,experience_years,phone,status) VALUES('Browser','security specialist','Test','Test',1,'0678111111','Працює')")).insertId,
          client:(await query("INSERT INTO Client(last_name,first_name,phone,contact_method,status) VALUES('Browser','security client','0678222222','Телефон','Активний')")).insertId,
        };
        const retryConsultation=(await query("INSERT INTO Consultation(client_id,specialist_id,consultation_date,status,agreed_price,agreed_duration_min) VALUES(?,?,DATE_ADD(NOW(),INTERVAL 41 MINUTE),'Запланована',0,60)",[clients[0],specialists[3]])).insertId;
        securityFixtures.reminder=(await query("INSERT INTO Reminder(consultation_id,reminder_type,channel,sent_time,scheduled_at,delivery_status,message_text) SELECT c.consultation_id,'За годину','SMS',DATE_SUB(c.consultation_date,INTERVAL 1 HOUR),DATE_SUB(c.consultation_date,INTERVAL 1 HOUR),'Помилка',CONCAT('Нагадуємо про консультацію ',DATE_FORMAT(c.consultation_date,'%d.%m.%Y о %H:%i'),' (психолог ',sp.full_name,')') FROM Consultation c JOIN Specialist sp ON sp.specialist_id=c.specialist_id WHERE c.consultation_id=?",[retryConsultation])).insertId;
        // Synthetic stress fixture for every table/card. Never copied from the working DB.
        const longClient=(await query("INSERT INTO Client(last_name,first_name,phone,contact_method,status) VALUES(?,?,?,'Телефон','Активний')",["QA","ДовгеІмя".repeat(17),"0678333333"])).insertId;
        const longSpecialist=(await query("INSERT INTO Specialist(last_name,first_name,specialization,education,experience_years,phone,status) VALUES(?,?,'Test','Test',1,?,'Працює')",["QA","ДовгийПсихолог".repeat(10),"0678444444"])).insertId;
        const longService=(await query("INSERT INTO ServiceType(service_name,format,duration_min,price) VALUES(?,'Онлайн',60,99999.99)",["QA "+"ТривалаНазваПослуги".repeat(7)])).insertId;
        const longTopic=(await query("INSERT INTO Topic(topic_name,category) VALUES(?,?)",["QA "+"ДовгаТема".repeat(15),"QA category"])).insertId;
        const longId=(await query("INSERT INTO Consultation(client_id,specialist_id,service_id,consultation_date,status,agreed_price,agreed_duration_min) VALUES(?,?,?,?,'Запланована',99999.99,60)",[longClient,longSpecialist,longService,date(90).replace("T"," ")])).insertId;
        await query("INSERT INTO ConsultationTopic(consultation_id,topic_id) VALUES(?,?),(?,?)",[longId,longTopic,longId,topicId]);
        await expect("/add_payment",payment(longId,"99999.99","Передоплата","UX-LONG-AMOUNT"),201);
        // Browser creates, confirms and pays itself. Only the time shift uses
        // direct SQL on an explicitly private verified fixture.
        let flowId;
        const flowDate=date(91,"10:00");
        const flowDb=async phase=>{
          if(phase==="created"){
            flowId=await lookup(0,0,flowDate);
            const c=await cRow(flowId);assert.equal(c.status,"Запланована");assert.equal(c.agreed_price,"1000.00");return flowId;
          }
          assert(flowId);
          if(phase==="advance"){
            assert.equal((await cRow(flowId)).status,"Підтверджена");assert.equal(await net(flowId),"1000.00");
            const receipts=await query("SELECT receipt_number,amount,origin_consultation_id FROM Payment WHERE consultation_id=? ORDER BY payment_id",[flowId]);
            assert.deepEqual(receipts.map(p=>[p.receipt_number,p.amount,Number(p.origin_consultation_id)]),[["UX-FLOW-ADVANCE","250.25",flowId],["UX-FLOW-FINAL","749.75",flowId]]);
            const update=await query("UPDATE Consultation SET consultation_date=? WHERE consultation_id=? AND status='Підтверджена'",[date(-101,"07:13").replace("T"," "),flowId]);assert.equal(update.affectedRows,1);
          }else if(phase==="complete"){
            assert.equal((await cRow(flowId)).status,"Проведена");assert.equal(await net(flowId),"1000.00");
          }else assert.fail("Unexpected synthetic workflow phase");
        };
        await ux.test("real Edge desktop/tablet/mobile, CSP/CSRF login, actions, forms and logout",async()=>{
          await require("./uxBrowser").runBrowser({base,loginName:"step2-test",password,day:nextDay,calendarPath,clientId:clients[0],specialistId:specialists[0],serviceId:calendarServiceId,otherClientId:clients[5],conflictDate,detailId:overnight,receipt,privateNote,cancelFixture,securityFixtures,journalFixtures,flowDate,flowDb,today});
          assert.equal((await cRow(cancelFixture)).status,"Скасована");
          assert.equal(await net(cancelFixture),"75.00");
          assert.equal((await cRow(securityFixtures.confirm)).status,"Підтверджена");
          assert.equal((await cRow(securityFixtures.complete)).status,"Проведена");
          assert.equal((await cRow(securityFixtures.noShow)).status,"Неявка");
          assert.equal(await cRow(securityFixtures.remove),undefined);
          assert.equal((await row("SELECT delivery_status FROM Reminder WHERE reminder_id=?",[securityFixtures.reminder])).delivery_status,"Надіслано");
          for(const [table,column,key] of [["Client","client_id","client"],["Specialist","specialist_id","specialist"],["ServiceType","service_id","service"],["Topic","topic_id","topic"]]){
            assert.equal(Number((await row("SELECT COUNT(*) AS n FROM "+table+" WHERE "+column+"=?",[securityFixtures[key]])).n),0);
          }
        });
      }
    });
    await t.test("login rate limiter blocks the fifth failed credential attempt",async()=>{
      const anon=await anonymousSession();
      for(let i=0;i<5;i++){
        const r=await fetch(base+"/login",{method:"POST",redirect:"manual",headers:{Cookie:anon.cookie,"Content-Type":"application/x-www-form-urlencoded"},
          body:new URLSearchParams({login:"step2-test",password:"Not the synthetic password",_csrf:anon.csrf})});
        assert.equal(r.status,i===4?429:401);if(i===4)assert(Number(r.headers.get("retry-after"))>0);
      }
      const blocked=await fetch(base+"/login",{method:"POST",redirect:"manual",headers:{Cookie:anon.cookie,"Content-Type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({login:"step2-test",password,_csrf:anon.csrf})});
      assert.equal(blocked.status,429);
    });

  } finally {
    if (server) await new Promise(resolve=>server.close(resolve));
    if (closePool) await closePool();
    await db.end();
  }
});
