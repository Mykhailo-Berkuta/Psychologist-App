"use strict";

const {parseArgs}=require("node:util");
const {createHash}=require("node:crypto");

const ALTER=`ALTER TABLE Reminder
ADD COLUMN dispatch_state VARCHAR(12) NOT NULL DEFAULT 'ready' COMMENT 'ready, claimed, cancelled, unknown',
ADD COLUMN scheduled_at DATETIME NULL COMMENT 'Окремий плановий час; NULL для старих записів',
ADD COLUMN attempt_started_at DATETIME NULL,
ADD COLUMN simulated_at DATETIME NULL COMMENT 'Фактичний час успішної імітації, не зовнішньої доставки',
ADD COLUMN attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
ADD COLUMN claim_token CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
ADD COLUMN active_dispatch VARCHAR(30) GENERATED ALWAYS AS (CASE WHEN scheduled_at IS NOT NULL AND dispatch_state IN ('ready','claimed') AND delivery_status IN ('Очікує','Помилка') THEN reminder_type ELSE NULL END) STORED,
ADD CONSTRAINT chk_reminder_dispatch_state CHECK (dispatch_state IN ('ready','claimed','cancelled','unknown')),
ADD CONSTRAINT chk_reminder_claim CHECK ((dispatch_state='claimed' AND claim_token IS NOT NULL AND attempt_started_at IS NOT NULL AND scheduled_at IS NOT NULL) OR (dispatch_state<>'claimed' AND claim_token IS NULL)),
ADD CONSTRAINT uq_Reminder_active_dispatch UNIQUE (consultation_id, active_dispatch),
ADD INDEX idx_Reminder_dispatch_due (dispatch_state, delivery_status, scheduled_at)`;

// One atomic InnoDB ALTER: interruption leaves old or new shape, never
// intentionally edits historical rows. Existing sent_time stays intact;
// NULL scheduled_at marks unverified legacy tasks.
const NEW_COLUMNS=["dispatch_state","scheduled_at","attempt_started_at","simulated_at","attempt_count","claim_token","active_dispatch"];
const CHECKS=["chk_reminder_dispatch_state","chk_reminder_claim"];
const INDEXES=["uq_reminder_active_dispatch","idx_reminder_dispatch_due"];
const known = ["reminder_id","consultation_id","reminder_type","channel","sent_time","delivery_status","message_text"];
function requireCondition(condition,message){if(!condition)throw new Error(message);}
function sqlText(s){
  // MySQL adds charset introducers/backticks around identifiers/literals.
  // Never strip suffixes or mutate contents inside quoted string tokens.
  const tokens=String(s).match(/'(?:''|[^'])*'|`[^`]+`|[A-Za-z_][A-Za-z_0-9]*|\d+|<>|!=|\S/g)||[];
  return tokens.flatMap((token,index)=>/^_utf8(?:mb[34])?$/i.test(token)&&tokens[index+1]?.startsWith("'")?[]:
    [token.startsWith("'")?token:token.replace(/^`|`$/g,"").toLowerCase()]).join(" ");
}

async function inspect(query){
  const [table]=await query("SELECT ENGINE AS engine,TABLE_COLLATION AS collation FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='Reminder'");
  requireCondition(table?.engine==="InnoDB","Reminder table must exist and use InnoDB");
  const rows=await query("SHOW FULL COLUMNS FROM Reminder");
  const byName=new Map(rows.map(r=>[r.Field.toLowerCase(),r]));
  requireCondition(known.every(c=>byName.has(c)),"Unexpected Reminder baseline columns");
  const create=(await query("SHOW CREATE TABLE Reminder"))[0]["Create Table"];
  // Match exact normalized complete DDL lines, including CHECK enforcement.
  const lines=create.split(/\r?\n/).map(line=>sqlText(line.trim().replace(/,$/,"")));
  const expectLine=(value,label)=>requireCondition(lines.includes(sqlText(value)),"Unexpected Reminder "+label);
  const indexes=await query("SHOW INDEX FROM Reminder");
  const names=new Set(indexes.map(i=>i.Key_name.toLowerCase()));
  const constraintRows=await query("SELECT CONSTRAINT_NAME AS name,ENFORCED AS enforced FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='Reminder' AND CONSTRAINT_TYPE='CHECK'");
  const constraints=new Map(constraintRows.map(c=>[c.name.toLowerCase(),c.enforced]));
  function expectCheck(name,definition){
    requireCondition(constraints.get(name)==="YES","CHECK "+name+" is missing or not ENFORCED");
    expectLine("CONSTRAINT "+name+" CHECK "+definition,"CHECK "+name);
  }
  expectCheck("chk_reminder_delivery_status","((delivery_status in ('Очікує','Надіслано','Помилка')))");
  expectCheck("chk_reminder_type","((reminder_type in ('За добу','За годину')))");
  expectCheck("chk_reminder_channel","((channel in ('SMS','Telegram','Email')))");
  expectLine("CONSTRAINT fk_Reminder_Consultation FOREIGN KEY (consultation_id) REFERENCES Consultation (consultation_id) ON DELETE CASCADE","FK");
  for(const [name,type,nullable,defaultValue] of [
    ["reminder_id","int","NO",null],["consultation_id","int","NO",null],["reminder_type","varchar(30)","NO",null],
    ["channel","varchar(30)","NO",null],["sent_time","datetime","NO",null],
    ["delivery_status","varchar(30)","NO","Очікує"],["message_text","text","NO",null]
  ]){
    const row=byName.get(name);
    requireCondition(row.Type===type&&row.Null===nullable&&String(row.Default)===String(defaultValue),"Unexpected Reminder metadata for "+name);
  }
  requireCondition(byName.get("reminder_id").Extra==="auto_increment","Unexpected Reminder primary identifier");
  function checkIndex(name,fields,unique){
    const matching=indexes.filter(i=>i.Key_name.toLowerCase()===name).sort((a,b)=>a.Seq_in_index-b.Seq_in_index);
    requireCondition(matching.length===fields.length&&matching.every((i,j)=>i.Column_name.toLowerCase()===fields[j]&&Number(i.Non_unique)===(unique?0:1)&&i.Sub_part==null&&i.Visible==="YES"),"Unexpected index "+name);
  }
  checkIndex("primary",["reminder_id"],true);
  checkIndex("idx_reminder_delivery_status_sent_time",["delivery_status","sent_time"],false);
  // A partial 001 is not an acceptable baseline, including on startup.
  const baseline="Incomplete migration 001; verify 001 schema before migration 002";
  const coreColumns=await query(`SELECT LOWER(TABLE_NAME) AS tbl,LOWER(COLUMN_NAME) AS col,COLUMN_TYPE AS type,EXTRA AS extra
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()`);
  const core=new Map(coreColumns.map(c=>[c.tbl+"."+c.col,c]));
  for(const [key,type,extra] of [
    ["consultation.agreed_duration_min","int"],["consultation.agreed_duration_is_estimated","tinyint(1)"],
    ["consultation.rescheduled_from_id","int"],["consultation.reschedule_reason","varchar(255)"],
    ["consultation.active_slot","datetime","STORED GENERATED"],["payment.origin_consultation_id","int"],
    ["servicetype.is_archived","tinyint(1)"],["topic.is_archived","tinyint(1)"]
  ]){const col=core.get(key);requireCondition(col?.type===type&&(!extra||col.extra===extra),baseline+": "+key);}
  const coreConstraints=await query(`SELECT LOWER(TABLE_NAME) AS tbl,LOWER(CONSTRAINT_NAME) AS name,CONSTRAINT_TYPE AS type,ENFORCED AS enforced
    FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE()`);
  const coreChecks=new Map(coreConstraints.map(c=>[c.tbl+"."+c.name,c]));
  for(const key of ["consultation.chk_consultation_status_v2","consultation.chk_consultation_agreed_duration",
    "consultation.chk_consultation_duration_estimated","consultation.chk_consultation_reschedule_reason",
    "servicetype.chk_service_type_archived","topic.chk_topic_archived"]){
    const c=coreChecks.get(key);requireCondition(c?.type==="CHECK"&&c.enforced==="YES",baseline+": "+key);
  }
  const ddl=(await query("SHOW CREATE TABLE Consultation"))[0]["Create Table"].split(/\r?\n/).map(line=>sqlText(line.trim().replace(/,$/,"")));
  requireCondition(ddl.includes(sqlText("CONSTRAINT chk_consultation_status_v2 CHECK ((status in ('Запланована','Підтверджена','Проведена','Скасована','Перенесена','Неявка')))")),baseline+": status CHECK");
  const slotLine=ddl.find(line=>line.startsWith("active_slot "));
  requireCondition(slotLine?.split(" comment ")[0]===sqlText("active_slot datetime GENERATED ALWAYS AS ((case when (status in ('Запланована','Підтверджена','Проведена','Неявка')) then consultation_date else NULL end)) STORED"),baseline+": active_slot generation");
  const coreIndexes=await query("SHOW INDEX FROM Consultation");
  for(const [name,fields] of [["uq_consultation_specialist_active_slot",["specialist_id","active_slot"]],
    ["uq_consultation_client_active_slot",["client_id","active_slot"]],["uq_consultation_rescheduled_from",["rescheduled_from_id"]]]){
    const index=coreIndexes.filter(i=>i.Key_name.toLowerCase()===name).sort((a,b)=>a.Seq_in_index-b.Seq_in_index);
    requireCondition(index.length===fields.length&&index.every((i,j)=>i.Column_name.toLowerCase()===fields[j]&&Number(i.Non_unique)===0&&i.Sub_part==null&&i.Visible==="YES"),baseline+": "+name);
  }
  const fks=await query(`SELECT LOWER(k.TABLE_NAME) AS tbl,LOWER(k.CONSTRAINT_NAME) AS name,LOWER(k.COLUMN_NAME) AS col,
      LOWER(k.REFERENCED_TABLE_NAME) AS ref,LOWER(k.REFERENCED_COLUMN_NAME) AS refcol,r.DELETE_RULE AS rule
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
    WHERE k.CONSTRAINT_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL`);
  for(const [tbl,name,col,ref,refcol] of [
    ["consultation","fk_consultation_rescheduled_from","rescheduled_from_id","consultation","consultation_id"],
    ["consultation","fk_consultation_servicetype_history","service_id","servicetype","service_id"],
    ["payment","fk_payment_origin_consultation","origin_consultation_id","consultation","consultation_id"],
    ["consultationtopic","fk_consultationtopic_topic_history","topic_id","topic","topic_id"]
  ])requireCondition(fks.some(f=>f.tbl===tbl&&f.name===name&&f.col===col&&f.ref===ref&&f.refcol===refcol&&f.rule==="RESTRICT"),baseline+": "+name);
  const none=NEW_COLUMNS.every(c=>!byName.has(c))&&CHECKS.every(c=>!constraints.has(c))&&INDEXES.every(c=>!names.has(c));
  if(none)return "old";
  requireCondition(NEW_COLUMNS.every(c=>byName.has(c))&&CHECKS.every(c=>constraints.has(c))&&INDEXES.every(c=>names.has(c)),
    "Mixed/unrecognized Reminder schema; no automatic changes. Review SHOW CREATE TABLE Reminder.");
  for(const [name,type,nullable,defaultValue] of [
    ["dispatch_state","varchar(12)","NO","ready"],["scheduled_at","datetime","YES",null],
    ["attempt_started_at","datetime","YES",null],["simulated_at","datetime","YES",null],
    ["attempt_count","int unsigned","NO","0"],["claim_token","char(36)","YES",null],["active_dispatch","varchar(30)","YES",null]
  ]){
    const row=byName.get(name);
    requireCondition(row.Type===type&&row.Null===nullable&&String(row.Default)===String(defaultValue),"Unexpected Reminder metadata for "+name);
  }
  requireCondition(byName.get("claim_token").Collation==="ascii_bin"&&byName.get("active_dispatch").Extra==="STORED GENERATED","Unexpected claim/generation metadata");
  checkIndex("uq_reminder_active_dispatch",["consultation_id","active_dispatch"],true);
  checkIndex("idx_reminder_dispatch_due",["dispatch_state","delivery_status","scheduled_at"],false);
  // Compare exact normalized generated definition and checks; don't accept
  // merely matching names or broken Unicode literals.
  const dispatchCollation=byName.get("active_dispatch").Collation;
  requireCondition(/^utf8mb4_[a-z0-9_]+$/.test(dispatchCollation)&&dispatchCollation===table.collation,"Unexpected active_dispatch collation");
  // SHOW CREATE may spell out COLLATE and the redundant CHARACTER SET on
  // a table restored from mysqldump. Accept only the exact equivalents of
  // the same expression and the verified table-default utf8mb4 collation.
  const generated=" GENERATED ALWAYS AS ((case when ((scheduled_at is not null) and (dispatch_state in ('ready','claimed')) and (delivery_status in ('Очікує','Помилка'))) then reminder_type else NULL end)) STORED";
  requireCondition(["active_dispatch varchar(30)"+generated,
    "active_dispatch varchar(30) COLLATE "+dispatchCollation+generated,
    "active_dispatch varchar(30) CHARACTER SET utf8mb4 COLLATE "+dispatchCollation+generated]
    .some(line=>lines.includes(sqlText(line))),"Unexpected Reminder active_dispatch generation");
  expectCheck("chk_reminder_dispatch_state","((dispatch_state in ('ready','claimed','cancelled','unknown')))");
  expectCheck("chk_reminder_claim","((((dispatch_state = 'claimed') and (claim_token is not null) and (attempt_started_at is not null) and (scheduled_at is not null)) or ((dispatch_state <> 'claimed') and (claim_token is null))))");
  return "new";
}
async function assertReady(query){
  requireCondition(await inspect(query)==="new","Потрібна міграція 002 (Reminder). Зупиніть записи, створіть резервну копію і виконайте перевірку/міграцію за README.");
}
async function main(argv){
  const {values:v}=parseArgs({args:argv,options:{database:{type:"string"},check:{type:"boolean"},apply:{type:"boolean"},"backup-confirmed":{type:"boolean"},"writers-stopped":{type:"boolean"},help:{type:"boolean"}}});
  if(v.help){console.log("node database/migrations/002_reminder_dispatch.js --database NAME --check\nnode database/migrations/002_reminder_dispatch.js --database NAME --apply --backup-confirmed --writers-stopped\nExplicit process DB_USER, DB_PASSWORD, optional DB_HOST/DB_PORT; no .env.");return;}
  requireCondition(Boolean(v.check)!==Boolean(v.apply),"Choose exactly one of --check or --apply");
  requireCondition(/^[A-Za-z0-9_]{1,64}$/.test(v.database||""),"Explicit --database NAME required");
  requireCondition(!v.apply||(v["backup-confirmed"]&&v["writers-stopped"]),"--apply requires --backup-confirmed and --writers-stopped");
  requireCondition(process.env.DB_USER&&process.env.DB_PASSWORD!==undefined,"Explicit DB_USER and DB_PASSWORD required; .env is not read");
  const port=Number(process.env.DB_PORT||3306);requireCondition(Number.isInteger(port)&&port>0&&port<=65535,"Invalid DB_PORT");
  const conn=await require("mysql2/promise").createConnection({host:process.env.DB_HOST||"127.0.0.1",port,user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:v.database,charset:"utf8mb4",connectTimeout:10000});
  const query=async(sql,args=[])=> (await conn.query(sql,args))[0];
  const lock="psychologist-002:"+createHash("sha256").update(v.database.toLowerCase()).digest("hex").slice(0,40);
  let locked=false;
  try{
    const [target]=await query("SELECT DATABASE() AS db,VERSION() AS version");
    const version=/^(\d+)\.(\d+)\.(\d+)/.exec(target.version);
    requireCondition(target.db.toLowerCase()===v.database.toLowerCase()&&version&&!/MariaDB/i.test(target.version)&&(+version[1]>8||(+version[1]===8&&(+version[2]>0||+version[3]>=16))),"MySQL 8.0.16+ and explicit target required");
    if(v.apply){locked=Number((await query("SELECT GET_LOCK(?,0) AS ok",[lock]))[0].ok)===1;requireCondition(locked,"Migration already running");}
    const shape=await inspect(query);
    console.log("Target: "+target.db+"; Reminder shape: "+shape+"; mode: "+(v.check?"read-only":"apply"));
    const [before]=await query("SELECT COUNT(*) AS total FROM Reminder");
    console.log("Rows preserved: "+before.total);
    if(v.apply&&shape==="old")await query(ALTER);
    if(v.apply)await assertReady(query);
    const [after]=await query("SELECT COUNT(*) AS total FROM Reminder");
    requireCondition(String(before.total)===String(after.total),"Unexpected row count change; stop writers and investigate");
    console.log(v.check?"Read-only check complete.":"Migration 002 verified; historical sent_time retained; legacy tasks are not sent without revalidation.");
  }finally{try{if(locked)await query("SELECT RELEASE_LOCK(?)",[lock]);}finally{await conn.end();}}
}
if(require.main===module)main(process.argv.slice(2)).catch(err=>{console.error(err.code||err.message);console.error("Keep writers stopped after any DDL error; inspect with --check. No rows automatically restored/deleted.");process.exitCode=1;});
module.exports={inspect,assertReady,ALTER,main};
