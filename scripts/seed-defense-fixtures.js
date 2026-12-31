"use strict";

// Explicitly opt-in, append-only training data. Never runs at app startup,
// never reads .env, never sends reminders, never uses an external host.
const {parseArgs}=require("node:util");
const {createHash}=require("node:crypto");
const path=require("node:path"),os=require("node:os");
const mysql=require("mysql2/promise");
const fixture=require("../database/fixtures/defense2027");
const {PREFIX,RECEIPT_PREFIX,CONTACT_PREFIX,clients,rows,markerSpecs,receiptKeys,planFixture,summary}=fixture;
const KEYS={Client:["client_id"],Specialist:["specialist_id"],ServiceType:["service_id"],Topic:["topic_id"],
  Consultation:["consultation_id"],ConsultationTopic:["consultation_id","topic_id"],Payment:["payment_id"],Reminder:["reminder_id"]};
const check=(ok,message)=>{if(!ok)throw new Error(message);};
const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const normalizedPath=p=>path.resolve(p).toLowerCase();
const one=async(q,sql,args=[]) => (await q(sql,args))[0];
function settings(argv,env=process.env){
  const {values:v}=parseArgs({args:argv,options:{database:{type:"string"},check:{type:"boolean"},apply:{type:"boolean"},
    "backup-confirmed":{type:"boolean"},"writers-stopped":{type:"boolean"},"isolated-test":{type:"boolean"},help:{type:"boolean"}}});
  if(v.help)return {help:true};
  check(Boolean(v.check)!==Boolean(v.apply),"Choose exactly one of --check or --apply");
  check(/^psychologist(?:_[a-z0-9_]+)?$/i.test(v.database||"")&&v.database.length<=64,"Explicit Psychologist database required");
  check(!v.apply||(v["backup-confirmed"]&&v["writers-stopped"]),"--apply requires --backup-confirmed and --writers-stopped");
  check(["127.0.0.1","localhost","::1"].includes(env.DB_HOST)&&env.DB_USER&&env.DB_PASSWORD!==undefined&&/^\d+$/.test(env.DB_PORT||""),
    "Explicit local DB_HOST, DB_PORT, DB_USER and DB_PASSWORD required; .env is not read");
  const port=Number(env.DB_PORT);check(Number.isInteger(port)&&port>0&&port<=65535,"Invalid DB_PORT");
  const isolated=Boolean(v["isolated-test"]);
  if(isolated){
    const dir=env.BUSINESS_TEST_DATADIR;
    check(port!==3306&&port!==33060&&env.DB_HOST==="127.0.0.1"&&env.BUSINESS_TEST_ISOLATED==="1"&&dir&&
      normalizedPath(dir).startsWith(normalizedPath(os.tmpdir())+path.sep.toLowerCase())&&
      path.basename(path.dirname(dir)).startsWith("psychologist-"),"Invalid isolated-test target");
  }else{
    check(port===3306&&/^psychologist$/i.test(v.database),"Only the explicit local Psychologist database on port 3306 is supported outside --isolated-test");
  }
  return {database:v.database,apply:Boolean(v.apply),host:env.DB_HOST,port,user:env.DB_USER,password:env.DB_PASSWORD,
    isolated,datadir:isolated?env.BUSINESS_TEST_DATADIR:null};
}
async function assertTarget(q,s){
  const target=await one(q,"SELECT DATABASE() AS db,VERSION() AS version,@@port AS port,@@datadir AS datadir,@@foreign_key_checks AS fkc,@@unique_checks AS uc,@@sql_mode AS mode");
  const v=/^(\d+)\.(\d+)\.(\d+)/.exec(target.version);
  check(String(target.db).toLowerCase()===s.database.toLowerCase()&&Number(target.port)===s.port&&v&&!/MariaDB/i.test(target.version)&&
    (+v[1]>8||(+v[1]===8&&(+v[2]>0||+v[3]>=16))),"Target mismatch or unsupported MySQL version");
  check(!s.isolated||normalizedPath(target.datadir)===normalizedPath(s.datadir),"Isolated datadir mismatch");
  check(Number(target.fkc)===1&&Number(target.uc)===1&&/STRICT_(?:TRANS|ALL)_TABLES/i.test(target.mode),"Strict SQL mode and constraint checks are required");
  return target.db;
}
async function assertSchema(q){
  await require("../database/migrations/002_reminder_dispatch").assertReady(q);
  await require("../database/migrations/003_person_names").assertReady(q);
  const tables=await q("SELECT TABLE_NAME AS name,ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'");
  check(tables.length===Object.keys(KEYS).length&&Object.keys(KEYS).every(t=>tables.some(r=>r.name.toLowerCase()===t.toLowerCase()&&r.engine==="InnoDB")),
    "Expected eight InnoDB application tables");
  const columns=await q("SELECT COLUMN_NAME AS name,EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND LOWER(TABLE_NAME)='consultation'");
  check(columns.some(c=>c.name==="active_slot"&&/STORED GENERATED/i.test(c.extra))&&
    ["agreed_duration_min","agreed_duration_is_estimated","rescheduled_from_id","reschedule_reason","cancel_reason"].every(name=>columns.some(c=>c.name===name)),
    "Consultation schema 001 required");
  const constraints=await q("SELECT CONSTRAINT_NAME AS name,ENFORCED AS enforced FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE()");
  for(const name of ["chk_consultation_agreed_duration","chk_consultation_status_v2","chk_consultation_cancel_reason",
    "uq_Consultation_specialist_active_slot","uq_Consultation_client_active_slot","uq_Consultation_rescheduled_from",
    "fk_Consultation_rescheduled_from","fk_Payment_origin_consultation","chk_payment_amount",
    "fk_ConsultationTopic_Topic_history","chk_service_type_archived","chk_topic_archived"]){
    check(constraints.some(c=>c.name.toLowerCase()===name.toLowerCase()&&c.enforced==="YES"),"Required enforced constraint missing: "+name);
  }
  const indexes=await q("SELECT INDEX_NAME AS name,NON_UNIQUE AS nonUnique,GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND LOWER(TABLE_NAME)='consultation' GROUP BY INDEX_NAME,NON_UNIQUE");
  for(const [name,cols] of [["uq_Consultation_specialist_active_slot","specialist_id,active_slot"],["uq_Consultation_client_active_slot","client_id,active_slot"],["uq_Consultation_rescheduled_from","rescheduled_from_id"]]){
    check(indexes.some(i=>i.name.toLowerCase()===name.toLowerCase()&&Number(i.nonUnique)===0&&i.cols===cols),"Required unique index shape missing: "+name);
  }
  const payCols=await q("SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND LOWER(TABLE_NAME)='payment'");
  check(payCols.some(c=>c.name==="origin_consultation_id"),"Payment schema 001 required");
}
function rowKey(table,row){return KEYS[table].map(k=>String(row[k])).join(":");}
async function snapshot(q){
  const result={};
  for(const [table,keys] of Object.entries(KEYS)){
    const records=await q("SELECT * FROM "+table+" ORDER BY "+keys.join(","));
    result[table]=new Map(records.map(row=>[rowKey(table,row),hash(row)]));
  }
  return result;
}
function assertPreserved(before,after,delta){
  for(const [table,map] of Object.entries(before)){
    check(after[table].size===map.size+(delta[table]||0),"Unexpected row count: "+table);
    check([...map].every(([key,digest])=>after[table].get(key)===digest),"Unexpected change to existing rows: "+table);
  }
}
function counters(snap){return Object.fromEntries(Object.entries(snap).map(([k,v])=>[k,v.size]));}
async function existingBatch(q){
  const people=await q("SELECT client_id,email,phone FROM Client WHERE email LIKE ? OR phone LIKE ?",[CONTACT_PREFIX+"%","00002027%"]);
  const appointments=await q("SELECT consultation_id,client_id,notes FROM Consultation WHERE notes LIKE ?",[PREFIX+"%"]);
  const payments=await q("SELECT receipt_number,consultation_id,origin_consultation_id FROM Payment WHERE receipt_number LIKE ?",[RECEIPT_PREFIX+"%"]);
  if(!people.length&&!appointments.length&&!payments.length)return false;
  const byEmail=new Map(people.map(p=>[p.email,p]));
  const peopleGood=people.length===clients.length&&byEmail.size===clients.length&&clients.every(c=>byEmail.get(c.email)?.phone===c.phone);
  const ids=new Set(people.map(p=>Number(p.client_id)));
  const consultationIds=new Set(appointments.map(c=>Number(c.consultation_id)));
  const markerCounts=new Map();
  for(const a of appointments){const key=Number(a.client_id)+"|"+a.notes;markerCounts.set(key,(markerCounts.get(key)||0)+1);}
  const expectedCounts=new Map();
  for(const spec of markerSpecs){
    const who=byEmail.get(clients[spec.clientKey-1].email)?.client_id;
    const key=Number(who)+"|"+spec.note;expectedCounts.set(key,(expectedCounts.get(key)||0)+1);
  }
  const notesGood=appointments.length===rows.length&&appointments.every(c=>ids.has(Number(c.client_id)))&&markerCounts.size===expectedCounts.size&&
    [...expectedCounts].every(([key,count])=>markerCounts.get(key)===count);
  const payGood=payments.length===receiptKeys.length&&new Set(payments.map(p=>p.receipt_number)).size===receiptKeys.length&&
    receiptKeys.every(number=>payments.some(p=>p.receipt_number===number))&&payments.every(p=>consultationIds.has(Number(p.consultation_id))&&consultationIds.has(Number(p.origin_consultation_id)));
  check(peopleGood&&notesGood&&payGood,"DEMO27 markers already exist but cohort is incomplete or changed; no overwrite or reinsertion");
  return true; // Do not repair or reset a cohort already used/edited in the app.
}
async function readInputs(q,lock){
  // The application also locks specialists before clients/consultations. This
  // is an offline maintenance tool: all writers must be stopped before apply.
  const suffix=lock?" FOR UPDATE":"";
  const specialists=await q("SELECT specialist_id,status FROM Specialist ORDER BY specialist_id"+suffix);
  const services=await q("SELECT service_id,service_name,format,duration_min,price,is_archived FROM ServiceType ORDER BY service_id"+suffix);
  const topics=await q("SELECT topic_id,topic_name,is_archived FROM Topic ORDER BY topic_id"+suffix);
  const {now}=await one(q,"SELECT DATE_FORMAT(NOW(),'%Y-%m-%d %H:%i:%s') AS now");
  // Include all existing occupied intervals, not just exact start uniqueness.
  const occupied=await q("SELECT specialist_id,DATE_FORMAT(consultation_date,'%Y-%m-%d %H:%i:%s') AS start,DATE_FORMAT(DATE_ADD(consultation_date,INTERVAL agreed_duration_min MINUTE),'%Y-%m-%d %H:%i:%s') AS end FROM Consultation WHERE status IN ('Запланована','Підтверджена','Проведена','Неявка')");
  check(occupied.every(c=>c.start&&c.end&&c.start<c.end),"Existing occupied interval has invalid duration");
  return {now,specialists,services,topics,occupied};
}
async function addRows(q,plan){
  const clientIds=new Map(),consultationIds=new Map();
  for(const c of plan.clients){
    const result=await q("INSERT INTO Client(last_name,first_name,patronymic,birth_date,gender,phone,email,contact_source,contact_method,registration_date,status) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      [c.last_name,c.first_name,c.patronymic,c.birth_date,c.gender,c.phone,c.email,c.contact_source,c.contact_method,c.registration_date,c.status]);
    clientIds.set(c.key,Number(result.insertId));
  }
  for(const c of plan.consultations){
    const previous=c.predecessor?consultationIds.get(c.predecessor):null;
    check(!c.predecessor||previous,"Missing synthetic predecessor");
    const result=await q("INSERT INTO Consultation(client_id,specialist_id,service_id,consultation_date,status,meeting_place,agreed_price,agreed_duration_min,agreed_duration_is_estimated,rescheduled_from_id,reschedule_reason,cancel_reason,notes) VALUES(?,?,?,?,?,?,?,?,0,?,?,?,?)",
      [clientIds.get(c.clientKey),c.specialistId,c.serviceId,c.start,c.status,c.place,c.price,c.duration,previous,c.rescheduleReason,c.cancel,c.note]);
    const id=Number(result.insertId);consultationIds.set(c.label,id);
    for(const topic of c.topicIds)await q("INSERT INTO ConsultationTopic(consultation_id,topic_id) VALUES(?,?)",[id,topic]);
    for(const p of c.payments){
      const origin=consultationIds.get(p.origin);check(origin,"Missing synthetic payment origin");
      await q("INSERT INTO Payment(consultation_id,origin_consultation_id,payment_date,amount,payment_method,payment_type,receipt_number) VALUES(?,?,?,?,?,?,?)",
        [id,origin,p.date,p.amount,p.method,p.type,p.receipt]);
    }
    for(const r of c.reminderDefs){
      // The exact same channel / text / offset as buildReminders(). Cancelled
      // examples describe unattempted planned tasks, not simulated delivery.
      const result=await q(`INSERT INTO Reminder(consultation_id,reminder_type,channel,sent_time,scheduled_at,delivery_status,message_text,dispatch_state)
        SELECT c.consultation_id,?,CASE cl.contact_method WHEN 'Телефон' THEN 'SMS' ELSE cl.contact_method END,?,?,'Очікує',
          CONCAT('Нагадуємо про консультацію ',DATE_FORMAT(c.consultation_date,'%d.%m.%Y о %H:%i'),' (психолог ',sp.full_name,')',
            IF(c.meeting_place IS NULL OR c.meeting_place='', '', CONCAT(CHAR(10),'Місце: ',c.meeting_place))),?
        FROM Consultation c JOIN Client cl ON cl.client_id=c.client_id JOIN Specialist sp ON sp.specialist_id=c.specialist_id WHERE c.consultation_id=?`,
        [r.type,r.at,r.at,r.state,id]);
      check(result.affectedRows===1,"Synthetic reminder insert failed");
    }
  }
  return {clientIds,consultationIds};
}
async function verifyNewRows(q,plan,ids){
  const allIds=[...ids.consultationIds.values()],summaryPlan=summary(plan);
  const addedPeople=await q("SELECT * FROM Client WHERE client_id IN (?)",[[...ids.clientIds.values()]]);
  check(addedPeople.length===plan.clients.length&&plan.clients.every(p=>addedPeople.some(a=>Number(a.client_id)===ids.clientIds.get(p.key)&&
    Object.entries(p).every(([k,v])=>k==="key"||a[k]===v)&&a.full_name===[p.last_name,p.first_name,p.patronymic].filter(Boolean).join(" "))),
    "Fixture client mismatch");
  const consultations=await q(`SELECT consultation_id,client_id,specialist_id,service_id,DATE_FORMAT(consultation_date,'%Y-%m-%d %H:%i:%s') AS start,
    status,meeting_place,agreed_price,agreed_duration_min,agreed_duration_is_estimated,rescheduled_from_id,reschedule_reason,cancel_reason,notes,active_slot
    FROM Consultation WHERE consultation_id IN (?)`,[allIds]);
  const payments=await q("SELECT consultation_id,origin_consultation_id,DATE_FORMAT(payment_date,'%Y-%m-%d') AS paid,amount,payment_method,payment_type,receipt_number FROM Payment WHERE consultation_id IN (?)",[allIds]);
  const topics=await q("SELECT consultation_id,topic_id FROM ConsultationTopic WHERE consultation_id IN (?)",[allIds]);
  const reminders=await q(`SELECT r.consultation_id,r.reminder_type,DATE_FORMAT(r.sent_time,'%Y-%m-%d %H:%i:%s') AS sent,DATE_FORMAT(r.scheduled_at,'%Y-%m-%d %H:%i:%s') AS scheduled,
    r.dispatch_state,r.delivery_status,r.attempt_count,r.attempt_started_at,r.simulated_at,r.claim_token,r.active_dispatch,r.channel,r.message_text,
    cl.contact_method,sp.full_name AS specialist_name,c.meeting_place,DATE_FORMAT(c.consultation_date,'%d.%m.%Y о %H:%i') AS start_label
    FROM Reminder r JOIN Consultation c ON c.consultation_id=r.consultation_id JOIN Client cl ON cl.client_id=c.client_id
    JOIN Specialist sp ON sp.specialist_id=c.specialist_id WHERE r.consultation_id IN (?)`,[allIds]);
  check(consultations.length===plan.consultations.length&&payments.length===summaryPlan.payments&&topics.length===summaryPlan.topicLinks&&reminders.length===summaryPlan.reminders,"Fixture child count mismatch");
  for(const c of plan.consultations){
    const id=ids.consultationIds.get(c.label),actual=consultations.find(r=>Number(r.consultation_id)===id);
    check(actual&&Number(actual.client_id)===ids.clientIds.get(c.clientKey)&&Number(actual.specialist_id)===c.specialistId&&
      actual.service_id===c.serviceId&&actual.start===c.start&&actual.status===c.status&&actual.meeting_place===c.place&&actual.agreed_price===c.price&&
      Number(actual.agreed_duration_min)===c.duration&&Number(actual.agreed_duration_is_estimated)===0&&actual.rescheduled_from_id===(c.predecessor?ids.consultationIds.get(c.predecessor):null)&&
      actual.cancel_reason===c.cancel&&actual.reschedule_reason===c.rescheduleReason&&actual.notes===c.note&&
      actual.active_slot===(fixture.OCCUPIED.has(c.status)?c.start:null),"Fixture consultation mismatch: "+c.label);
    const ownPay=payments.filter(p=>Number(p.consultation_id)===id);
    check(ownPay.length===c.payments.length&&c.payments.every(p=>ownPay.some(r=>r.receipt_number===p.receipt&&
      Number(r.origin_consultation_id)===ids.consultationIds.get(p.origin)&&r.paid===p.date&&r.amount===p.amount&&r.payment_method===p.method&&r.payment_type===p.type)),
      "Fixture payment mismatch: "+c.label);
    const ownTopics=topics.filter(t=>Number(t.consultation_id)===id);
    check(ownTopics.length===c.topicIds.length&&c.topicIds.every(t=>ownTopics.some(r=>Number(r.topic_id)===t)),"Fixture topic mismatch: "+c.label);
    const ownReminders=reminders.filter(r=>Number(r.consultation_id)===id);
    check(ownReminders.length===c.reminderDefs.length&&c.reminderDefs.every(goal=>ownReminders.some(r=>r.reminder_type===goal.type&&
      r.sent===goal.at&&r.scheduled===goal.at&&r.dispatch_state===goal.state&&r.delivery_status==="Очікує"&&Number(r.attempt_count)===0&&
      r.attempt_started_at===null&&r.simulated_at===null&&r.claim_token===null&&r.active_dispatch===(goal.state==="ready"?goal.type:null)&&
      r.channel===({Телефон:"SMS",Telegram:"Telegram",Email:"Email"})[r.contact_method]&&
      r.message_text==="Нагадуємо про консультацію "+r.start_label+" (психолог "+r.specialist_name+")"+(r.meeting_place?"\nМісце: "+r.meeting_place:""))),
      "Fixture reminder mismatch: "+c.label);
  }
  const collision=await one(q,`SELECT COUNT(*) AS n FROM Consultation a JOIN Consultation b ON a.consultation_id<>b.consultation_id
    AND (a.specialist_id=b.specialist_id OR a.client_id=b.client_id)
    AND a.consultation_date<DATE_ADD(b.consultation_date,INTERVAL b.agreed_duration_min MINUTE)
    AND b.consultation_date<DATE_ADD(a.consultation_date,INTERVAL a.agreed_duration_min MINUTE)
    WHERE a.consultation_id IN (?) AND a.active_slot IS NOT NULL AND b.active_slot IS NOT NULL`,[allIds]);
  check(Number(collision.n)===0,"Fixture overlaps an occupied consultation");
  const {now}=await one(q,"SELECT DATE_FORMAT(NOW(),'%Y-%m-%d %H:%i:%s') AS now");
  // No opportunity to bypass payment deadline while importing a planned row.
  check(plan.consultations.every(c=>!(fixture.ACTIVE.has(c.status)&&c.start<=now&&fixture.cents(c.net)<fixture.cents(c.price)))&&
    plan.consultations.every(c=>c.reminderDefs.every(r=>r.state!=="ready"||r.at>=now)),
    "Database clock passed a planned deadline during import; rollback and rerun after review");
}
async function runFixture(connection,s){
  const q=async(sql,args=[]) => (await connection.query(sql,args))[0];
  const target=await assertTarget(q,s);
  const lock="psychologist-demo27:"+createHash("sha256").update(target.toLowerCase()).digest("hex").slice(0,32);
  let locked=false,inTransaction=false;
  try{
    await assertSchema(q);
    if(s.apply){
      locked=Number((await one(q,"SELECT GET_LOCK(?,0) AS ok",[lock])).ok)===1;
      check(locked,"Another application of this fixture holds the lock");
      await q("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");await connection.beginTransaction();
    }else{
      await q("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await q("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    }
    inTransaction=true;
    if(await existingBatch(q)){
      await connection.rollback();inTransaction=false;
      return {target,mode:s.apply?"apply":"check",state:"already-present",newRows:0};
    }
    const before=await snapshot(q),plan=planFixture(await readInputs(q,s.apply));
    const stats=summary(plan);
    if(!s.apply){await connection.rollback();inTransaction=false;return {target,mode:"check",state:"ready",now:plan.now,before:counters(before),planned:stats};}
    const ids=await addRows(q,plan);
    await verifyNewRows(q,plan,ids);
    const after=await snapshot(q);
    const delta={Client:stats.clients,Consultation:stats.consultations,ConsultationTopic:stats.topicLinks,Payment:stats.payments,Reminder:stats.reminders};
    assertPreserved(before,after,delta);
    check(await existingBatch(q),"Fixture markers failed validation");
    await connection.commit();inTransaction=false;
    return {target,mode:"apply",state:"added",now:plan.now,before:counters(before),after:counters(after),added:stats,
      examples:Object.fromEntries(ids.consultationIds),originalRowsPreserved:true};
  }catch(error){
    if(inTransaction)await connection.rollback().catch(()=>{});
    throw error;
  }finally{if(locked)await q("SELECT RELEASE_LOCK(?)",[lock]);}
}
async function main(argv){
  const s=settings(argv);if(s.help){
    console.log("node scripts/seed-defense-fixtures.js --database Psychologist --check\nnode scripts/seed-defense-fixtures.js --database Psychologist --apply --backup-confirmed --writers-stopped\nExplicit loopback DB_HOST, DB_PORT, DB_USER, DB_PASSWORD; no .env; backup and stop all writers first. --isolated-test only on verified private test datadir.");return;
  }
  const connection=await mysql.createConnection({host:s.host,port:s.port,user:s.user,password:s.password,database:s.database,charset:"utf8mb4",dateStrings:true,connectTimeout:10000});
  try{const result=await runFixture(connection,s);console.log(JSON.stringify(result,null,2));return result;}finally{await connection.end();}
}
if(require.main===module)main(process.argv.slice(2)).catch(error=>{
  // Driver raw error objects include private SQL and potentially values.
  console.error(error.code?"Database/argument error: "+error.code:error.message);
  console.error("After any apply error keep writers stopped, check the exact target and backup, then run --check; never blindly replay an uncertain commit.");
  process.exitCode=1;
});
module.exports={settings,assertTarget,assertSchema,snapshot,assertPreserved,runFixture,main};

