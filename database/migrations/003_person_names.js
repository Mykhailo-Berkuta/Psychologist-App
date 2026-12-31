"use strict";

const {parseArgs}=require("node:util");
const {createHash}=require("node:crypto");
const {readFileSync,realpathSync,statSync}=require("node:fs");
const path=require("node:path");
const {personName}=require("../../utils/personName");
const BASE={
  Client:["client_id","full_name","birth_date","gender","phone","email","contact_source","contact_method","registration_date","status"],
  Specialist:["specialist_id","full_name","specialization","education","experience_years","phone","email","status"]
};
const PARTS=["last_name","first_name","patronymic"];
const TABLES=["Client","Specialist","ServiceType","Consultation","Topic","ConsultationTopic","Payment","Reminder"];
const DISPLAY="CONCAT_WS(' ',last_name,first_name,patronymic)";
// DB-level checks guard nonblank parts, normalized ordinary spaces, control
// characters, digits and markup. Application validation is stricter (Unicode
// letters/marks and legitimate name separators; NFC).
const PATTERN="'^[^[:space:][:cntrl:][:digit:]<>]+( [^[:space:][:cntrl:][:digit:]<>]+)*$'";
const checks=table=>{
  const prefix="chk_"+table.toLowerCase()+"_name_";
  return [
    [prefix+"last","REGEXP_LIKE(last_name,"+PATTERN+")"],
    [prefix+"first","REGEXP_LIKE(first_name,"+PATTERN+")"],
    [prefix+"patronymic","((patronymic IS NULL) OR REGEXP_LIKE(patronymic,"+PATTERN+"))"],
    [prefix+"length","CHAR_LENGTH("+DISPLAY+") <= 150"]
  ];
};
function requireCondition(condition,message){if(!condition)throw new Error(message);}
const ident=name=>{
  requireCondition(/^[A-Za-z_][A-Za-z_0-9]*$/.test(name),"Unexpected identifier");
  return "\x60"+name+"\x60";
};
function tokens(input){
  const values=String(input).match(/'(?:''|[^'])*'|\x60[^\x60]+\x60|[A-Za-z_][A-Za-z_0-9]*|\d+|<>|!=|<=|>=|\S/g)||[];
  return values.flatMap((v,i)=>/^_utf8(?:mb[34])?$/i.test(v)&&values[i+1]?.startsWith("'")?[]:
    [v.startsWith("'")?v:v.replace(/^\x60|\x60$/g,"").toLowerCase()]);
}
function stripOuter(values){
  while(values[0]==="("&&values.at(-1)===")"){
    let balance=0,all=true;
    for(let i=0;i<values.length;i++){
      if(values[i]==="(")balance++;
      if(values[i]===")")balance--;
      if(balance===0&&i!==values.length-1){all=false;break;}
    }
    if(!all||balance!==0)break;
    values=values.slice(1,-1);
  }
  return values;
}
const expression=value=>stripOuter(tokens(value)).join(" ");
async function inspectTable(query,table){
  const id=BASE[table][0],tag=table+" name schema";
  const [engine]=await query("SELECT ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",[table]);
  requireCondition(engine?.engine==="InnoDB","Unexpected "+tag+" table");
  const cols=await query("SHOW FULL COLUMNS FROM "+ident(table));
  const map=new Map(cols.map(c=>[c.Field,c]));
  requireCondition(BASE[table].every(name=>map.has(name)), "Missing baseline "+tag+" columns");
  const count=PARTS.filter(name=>map.has(name)).length;
  requireCondition(count===0||count===PARTS.length,"Mixed/unrecognized "+tag+" columns");
  requireCondition(cols.length===BASE[table].length+count,"Unexpected extra "+tag+" columns");
  const key=map.get(id),full=map.get("full_name");
  requireCondition(key.Type==="int"&&key.Null==="NO"&&key.Extra==="auto_increment","Unexpected "+tag+" identifier");
  const pk=(await query("SHOW INDEX FROM "+ident(table))).filter(r=>r.Key_name==="PRIMARY");
  requireCondition(pk.length===1&&pk[0].Column_name===id&&Number(pk[0].Non_unique)===0,"Unexpected "+tag+" primary key");
  const collation=full.Collation;
  requireCondition(full.Type==="varchar(150)"&&/^utf8mb4_[a-z0-9_]+$/.test(collation)&&full.Default===null,"Unexpected "+tag+" display metadata");
  const constraints=await query("SELECT CONSTRAINT_NAME AS name,ENFORCED AS enforced FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_TYPE='CHECK'",[table]);
  const checkMap=new Map(constraints.map(r=>[r.name.toLowerCase(),r.enforced]));
  const checkDefs=checks(table),hasChecks=checkDefs.filter(([name])=>checkMap.has(name)).length;
  const unexpected=constraints.filter(r=>r.name.toLowerCase().startsWith("chk_"+table.toLowerCase()+"_name_")&&!checkDefs.some(([n])=>n===r.name.toLowerCase()));
  requireCondition(unexpected.length===0,"Unexpected "+tag+" CHECK");
  const final=full.Extra==="VIRTUAL GENERATED";
  requireCondition(final||full.Extra===""&&full.Null==="NO","Unexpected "+tag+" full_name generation");
  if(count===0){
    requireCondition(!final&&hasChecks===0,"Mixed "+tag);
    return {shape:"old",collation};
  }
  for(const name of PARTS){
    const c=map.get(name);
    requireCondition(c.Type==="varchar(150)"&&c.Collation===collation&&c.Extra===""&&c.Default===null&&c.Null===(final&&name!=="patronymic"?"NO":"YES"),"Unexpected "+tag+" "+name+" metadata");
  }
  if(!final){
    requireCondition(hasChecks===0,"Mixed "+tag+" checks");
    return {shape:"prepared",collation};
  }
  requireCondition(hasChecks===checkDefs.length&&checkDefs.every(([name])=>checkMap.get(name)==="YES"),"Missing or disabled "+tag+" CHECK");
  const ddl=(await query("SHOW CREATE TABLE "+ident(table)))[0]["Create Table"];
  const lines=ddl.split(/\r?\n/).map(line=>line.trim().replace(/,$/,""));
  const fullLine=lines.find(line=>tokens(line)[0]==="full_name");
  const generated=fullLine&&/GENERATED ALWAYS AS\s+(.+)\s+VIRTUAL(?:\s+COMMENT.*)?$/i.exec(fullLine);
  requireCondition(generated&&expression(generated[1])===expression(DISPLAY),"Unexpected "+tag+" full_name expression");
  for(const [name,definition] of checkDefs){
    const line=lines.find(s=>tokens(s)[0]==="constraint"&&tokens(s)[1]===name);
    const match=line&&/\bCHECK\s+(.+)$/i.exec(line);
    requireCondition(match&&expression(match[1])===expression(definition),"Unexpected "+tag+" CHECK definition "+name);
  }
  return {shape:"final",collation};
}
async function inspect(query){
  const result={};
  for(const table of Object.keys(BASE))result[table]=await inspectTable(query,table);
  const fks=await query("SELECT k.COLUMN_NAME AS col,k.REFERENCED_TABLE_NAME AS ref,k.REFERENCED_COLUMN_NAME AS refcol,r.DELETE_RULE AS del,r.UPDATE_RULE AS upd FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME WHERE k.CONSTRAINT_SCHEMA=DATABASE() AND k.TABLE_NAME='Consultation' AND k.REFERENCED_TABLE_NAME IS NOT NULL AND k.REFERENCED_TABLE_SCHEMA=DATABASE()");
  for(const table of Object.keys(BASE)){
    const id=BASE[table][0],fk=fks.filter(r=>r.col===id);
    requireCondition(fk.length===1&&String(fk[0].ref).toLowerCase()===table.toLowerCase()&&fk[0].refcol===id&&["RESTRICT","NO ACTION"].includes(fk[0].del)&&["RESTRICT","NO ACTION"].includes(fk[0].upd),"Unexpected Consultation participant FK");
  }
  return result;
}
async function assertReady(query){
  const shapes=await inspect(query);
  requireCondition(Object.values(shapes).every(s=>s.shape==="final"),"Потрібна міграція 003 (ПІБ). Зупиніть записи, підготуйте підтверджену відповідність імен та резервну копію за README.");
}
function validateMapping(data,database){
  requireCondition(data&&typeof data==="object"&&!Array.isArray(data)&&data.database===database&&Object.keys(data).sort().join(",")==="Client,Specialist,database","Mapping has wrong target or keys");
  const result={};
  for(const table of Object.keys(BASE)){
    requireCondition(Array.isArray(data[table]),"Mapping requires "+table+" array");
    const rows=new Map();
    for(const entry of data[table]){
      requireCondition(entry&&typeof entry==="object"&&!Array.isArray(entry)&&Object.keys(entry).sort().join(",")==="first_name,id,last_name,original_full_name,patronymic","Invalid mapping entry fields ("+table+")");
      const {id,original_full_name}=entry;
      requireCondition(Number.isSafeInteger(id)&&id>0&&id<=2147483647&&!rows.has(id),"Invalid/duplicate mapping identifier ("+table+")");
      requireCondition(typeof original_full_name==="string","Original name missing ("+table+" ID "+id+")");
      const value=personName(entry);
      requireCondition(!value.error&&PARTS.every(name=>entry[name]===value[name]),"Invalid/noncanonical confirmed parts ("+table+" ID "+id+")");
      rows.set(id,{id,original_full_name,...value});
    }
    result[table]=rows;
  }
  return result;
}
function readMapping(filename,database){
  const file=realpathSync(filename),repo=realpathSync(path.resolve(__dirname,"../.."));
  const relative=path.relative(repo,file);
  // No personal mapping in the checkout (including via junction/symlink).
  requireCondition(relative!=""&&(relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative)),"Mapping file must be outside project repository");
  const stat=statSync(file);
  requireCondition(stat.isFile()&&stat.size<=10*1024*1024,"Invalid mapping file size");
  let data;
  try{data=JSON.parse(readFileSync(file,"utf8").replace(/^\uFEFF/,""));}
  catch(_){throw new Error("Cannot parse private JSON mapping");}
  return validateMapping(data,database);
}
const equalParts=(actual,wanted)=>PARTS.every(name=>actual[name]===wanted[name]);
async function verifyMapping(query,shapes,mapping,{fullyPopulated=false,lock=false}={}){
  const counts={};
  for(const table of Object.keys(BASE)){
    const id=BASE[table][0],shape=shapes[table].shape,map=mapping[table];
    const rows=await query("SELECT "+ident(id)+" AS id,full_name"+(shape==="old"?"":",last_name,first_name,patronymic")+" FROM "+ident(table)+" ORDER BY "+ident(id)+(lock?" FOR UPDATE":""));
    requireCondition(rows.length===map.size,"Mapping does not cover every "+table+" row");
    for(const row of rows){
      const wanted=map.get(Number(row.id));
      requireCondition(wanted,"Mapping missing/extra ID ("+table+")");
      if(shape==="final"){
        requireCondition(equalParts(row,wanted)&&row.full_name===wanted.full_name,"Final name differs from confirmed mapping ("+table+" ID "+row.id+")");
      }else{
        requireCondition(row.full_name===wanted.original_full_name,"Stale original name ("+table+" ID "+row.id+")");
        if(shape==="prepared"){
          const empty=PARTS.every(name=>row[name]===null);
          requireCondition(equalParts(row,wanted)||!fullyPopulated&&empty,"Unexpected partially populated name ("+table+" ID "+row.id+")");
        }
      }
    }
    counts[table]=rows.length;
  }
  return counts;
}
async function fingerprint(query){
  // Hash all unaffected column values server-side: do not download or print
  // clinical notes, contacts, reminder messages or financial records.
  const hash=createHash("sha256");
  for(const table of TABLES){
    const cols=(await query("SHOW COLUMNS FROM "+ident(table))).map(c=>c.Field)
      .filter(name=>!BASE[table]||name!=="full_name"&&!PARTS.includes(name)).sort();
    const pk=table==="ConsultationTopic"?["consultation_id","topic_id"]:[{
      Client:"client_id",Specialist:"specialist_id",ServiceType:"service_id",Consultation:"consultation_id",
      Topic:"topic_id",Payment:"payment_id",Reminder:"reminder_id"
    }[table]];
    const rows=await query("SELECT SHA2(CAST(JSON_ARRAY("+cols.map(ident).join(",")+") AS CHAR CHARACTER SET utf8mb4),256) AS digest FROM "+ident(table)+" ORDER BY "+pk.map(ident).join(","));
    hash.update(JSON.stringify([table,cols,rows.map(r=>r.digest)]));
  }
  return hash.digest("hex");
}
function prepareSql(table,collation){
  const add=PARTS.map((part,i)=>"ADD COLUMN "+ident(part)+" VARCHAR(150) CHARACTER SET utf8mb4 COLLATE "+collation+" NULL AFTER "+ident(i===0?BASE[table][0]:PARTS[i-1]));
  return "ALTER TABLE "+ident(table)+" "+add.join(", ");
}
function finishSql(table,collation){
  const type=" VARCHAR(150) CHARACTER SET utf8mb4 COLLATE "+collation;
  const fragments=[
    "MODIFY COLUMN last_name"+type+" NOT NULL",
    "MODIFY COLUMN first_name"+type+" NOT NULL",
    "DROP COLUMN full_name",
    "ADD COLUMN full_name"+type+" GENERATED ALWAYS AS ("+DISPLAY+") VIRTUAL AFTER patronymic",
    ...checks(table).map(([name,value])=>"ADD CONSTRAINT "+ident(name)+" CHECK ("+value+")")
  ];
  return "ALTER TABLE "+ident(table)+" "+fragments.join(", ");
}
async function main(argv){
  const {values:v}=parseArgs({args:argv,options:{database:{type:"string"},mapping:{type:"string"},check:{type:"boolean"},apply:{type:"boolean"},"backup-confirmed":{type:"boolean"},"writers-stopped":{type:"boolean"},help:{type:"boolean"}}});
  if(v.help){console.log("node database/migrations/003_person_names.js --database NAME --check [--mapping PRIVATE_JSON]\nnode database/migrations/003_person_names.js --database NAME --apply --mapping PRIVATE_JSON --backup-confirmed --writers-stopped\nExplicit DB_USER, DB_PASSWORD, optional DB_HOST/DB_PORT; .env is not read.");return;}
  requireCondition(Boolean(v.check)!==Boolean(v.apply),"Choose exactly one of --check or --apply");
  requireCondition(/^[A-Za-z0-9_]{1,64}$/.test(v.database||""),"Explicit --database NAME required");
  requireCondition(!v.apply||(v["backup-confirmed"]&&v["writers-stopped"]),"--apply requires --backup-confirmed and --writers-stopped");
  requireCondition(process.env.DB_USER&&process.env.DB_PASSWORD!==undefined,"Explicit DB_USER and DB_PASSWORD required; .env is not read");
  const port=Number(process.env.DB_PORT||3306);requireCondition(Number.isInteger(port)&&port>0&&port<=65535,"Invalid DB_PORT");
  const mapping=v.mapping?readMapping(v.mapping,v.database):null;
  const conn=await require("mysql2/promise").createConnection({host:process.env.DB_HOST||"127.0.0.1",port,user:process.env.DB_USER,password:process.env.DB_PASSWORD,database:v.database,charset:"utf8mb4",connectTimeout:10000});
  const query=async(sql,args=[]) => (await conn.query(sql,args))[0];
  const lock="psychologist-003:"+createHash("sha256").update(v.database.toLowerCase()).digest("hex").slice(0,40);
  let locked=false;
  try{
    const [target]=await query("SELECT DATABASE() AS db,VERSION() AS version");
    const version=/^(\d+)\.(\d+)\.(\d+)/.exec(target.version);
    requireCondition(String(target.db).toLowerCase()===v.database.toLowerCase()&&version&&!/MariaDB/i.test(target.version)&&(+version[1]>8||(+version[1]===8&&(+version[2]>0||+version[3]>=16))),"MySQL 8.0.16+ and explicit target required");
    if(v.apply){locked=Number((await query("SELECT GET_LOCK(?,0) AS ok",[lock]))[0].ok)===1;requireCondition(locked,"Migration already running");}
    await require("./002_reminder_dispatch").assertReady(query);
    let shapes=await inspect(query);
    console.log("Target: "+target.db+"; Client: "+shapes.Client.shape+"; Specialist: "+shapes.Specialist.shape+"; mode: "+(v.check?"read-only":"apply"));
    if(mapping){
      const counts=await verifyMapping(query,shapes,mapping);
      console.log("Confirmed mapping: Client "+counts.Client+"; Specialist "+counts.Specialist);
    }else{
      for(const table of Object.keys(BASE))console.log(table+" rows: "+(await query("SELECT COUNT(*) AS n FROM "+ident(table)))[0].n);
    }
    const ready=Object.values(shapes).every(s=>s.shape==="final");
    if(v.check){console.log("Read-only check complete"+(!ready&&!mapping?"; confirmed mapping required for apply.":"."));return;}
    if(ready){console.log("Already final; no writes.");return;}
    requireCondition(mapping,"Confirmed private mapping is required before any writes");
    // All originals/IDs were checked across BOTH tables before the first DDL.
    // MySQL DDL commits implicitly. Recognize old/prepared/final states and
    // verify exact mappings again when resumed; do not pretend two ALTERs atomic.
    const before=await fingerprint(query);
    for(const table of Object.keys(BASE)){
      if(shapes[table].shape==="old")await query(prepareSql(table,shapes[table].collation));
    }
    shapes=await inspect(query);
    await conn.beginTransaction();
    try{
      await verifyMapping(query,shapes,mapping,{lock:true});
      for(const table of Object.keys(BASE)){
        if(shapes[table].shape!=="prepared")continue;
        const id=BASE[table][0];
        for(const row of mapping[table].values()){
          await query("UPDATE "+ident(table)+" SET last_name=?,first_name=?,patronymic=? WHERE "+ident(id)+"=?",
            [row.last_name,row.first_name,row.patronymic,row.id]);
        }
      }
    }catch(error){await conn.rollback();throw error;}
    await conn.commit(); // uncertain result: inspect before retrying
    await verifyMapping(query,shapes,mapping,{fullyPopulated:true});
    for(const table of Object.keys(BASE)){
      if(shapes[table].shape!=="prepared")continue;
      // Original text is now in the explicitly confirmed private mapping
      // and the verified backup; only this derived display replaces it.
      await query(finishSql(table,shapes[table].collation));
      shapes=await inspect(query);
      await verifyMapping(query,shapes,mapping,{fullyPopulated:true});
    }
    await assertReady(query);
    requireCondition(before===await fingerprint(query),"Unexpected change outside name columns; stop writers and investigate");
    console.log("Migration 003 verified; IDs, all unrelated columns and history preserved.");
  }finally{try{if(locked)await query("SELECT RELEASE_LOCK(?)",[lock]);}finally{await conn.end();}}
}
if(require.main===module)main(process.argv.slice(2)).catch(err=>{
  // Driver messages may include actual names. Print only code, not SQL/values.
  console.error(err.code||err.message);
  console.error("Keep writers stopped after apply errors; inspect with --check and the same confirmed mapping. Do not manually drop tables or edit history.");
  process.exitCode=1;
});
module.exports={inspect,assertReady,validateMapping,readMapping,verifyMapping,prepareSql,finishSql,main};
