"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const path=require("node:path"),os=require("node:os");
const repair=require("../scripts/repair-demo-consultations");

test("demo correction plan and apply require explicit target, three unique IDs and approval",()=>{
  const flags=["--database","Psychologist","--plan",path.join(os.tmpdir(),"private-repair.json")];
  const env={DB_HOST:"127.0.0.1",DB_PORT:"3306",DB_USER:"synthetic",DB_PASSWORD:""};
  assert.deepEqual(repair.parseIds("14,7,11"),[7,11,14]);
  for(const ids of ["1,2","1,1,2","0,1,2","1,2,2147483648","1,2,3 OR 1=1","1,2,3,4"])assert.throws(()=>repair.parseIds(ids));
  assert.throws(()=>repair.settings([...flags,"--check","--ids","1,2,3"],env),/demo-confirmed/);
  assert.throws(()=>repair.settings([...flags,"--apply","--backup-confirmed","--writers-stopped"],env),/demo-confirmed/);
  assert.throws(()=>repair.settings([...flags,"--apply","--demo-confirmed","--backup-confirmed"],env),/writers-stopped/);
  assert.throws(()=>repair.settings([...flags,"--apply","--demo-confirmed","--backup-confirmed","--writers-stopped","--ids","1,2,3"],env),/saved plan/);
  assert.throws(()=>repair.settings([...flags,"--check"],{...env,DB_HOST:"remote.example.com"}),/Explicit local/);
  assert.throws(()=>repair.settings([...flags,"--check"],{...env,DB_PORT:"3307"}),/port 3306/);
  assert.throws(()=>repair.settings(["--database","Psychologist","--plan","unsafe.json","--check"],env),/absolute private/);
  assert.equal(repair.settings([...flags,"--apply","--demo-confirmed","--backup-confirmed","--writers-stopped"],env).apply,true);
  assert.deepEqual(repair.settings([...flags,"--check","--ids","1,2,3","--demo-confirmed"],env).ids,[1,2,3]);
});
