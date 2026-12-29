"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const auth=require("../utils/auth");
const security=require("../utils/security");
const validation=require("../utils/validation");
const {logError}=require("../utils/respond");

test("constant-length CSRF token and canonical local redirect; origin guard",()=>{
  const token=security.token();assert.match(token,/^[0-9a-f]{64}$/);assert.notEqual(token,security.token());
  assert(security.equalToken(token,token));
  for(const x of [undefined,null,[],[token],token+", "+token,token.slice(1),token.toUpperCase()])assert(!security.equalToken(token,x));
  for(const x of ["//evil.example","/\\evil.example","/\n/evil.example","/\t/evil.example","/%0a/evil.example","/%5cevil.example","/%2fevil.example","https://evil.example","/foo%00bar"])assert.equal(auth.safeNext(x),"/");
  assert.equal(auth.safeNext("/calendar?view=week"),"/calendar?view=week");
  const req=(headers={},protocol="http")=>({protocol,get(name){return headers[name]??(name==="Host"?"127.0.0.1:3000":undefined);}});
  assert(security.originAllowed(req({"Origin":"http://127.0.0.1:3000","Sec-Fetch-Site":"same-origin"}),null));
  assert(security.originAllowed(req(),null));
  assert(!security.originAllowed(req({"Origin":"http://127.0.0.1:3001"}),null));
  assert(!security.originAllowed(req({"Sec-Fetch-Site":"same-site"}),null));
  assert(!security.originAllowed(req({"Sec-Fetch-Site":"cross-site"}),null));
  assert(!security.originAllowed(req({"Origin":"null"}),null));
});
test("bounded login reservation, lockout, expiry and async scrypt verification",async()=>{
  let now=0;
  const limiter=auth.createLoginLimiter({now:()=>now,maxAttempts:2,windowMs:60000,maxKeys:1,maxConcurrent:1});
  const first=limiter.reserve("a");assert(first.allowed);assert(!limiter.reserve("b").allowed);
  assert.equal(first.finish(false),0);
  assert(!limiter.reserve("b").allowed);const second=limiter.reserve("a");assert(second.allowed);
  assert.equal(second.finish(false),60);assert(!limiter.reserve("a").allowed);
  now=60001;const third=limiter.reserve("b");assert(third.allowed);third.finish(true);
  assert.equal(limiter.size(),0);assert.equal(limiter.active(),0);
  const salt=crypto.randomBytes(16),hash="scrypt$"+salt.toString("hex")+"$"+crypto.scryptSync("Synthetic password",salt,64).toString("hex");
  assert(await auth.verifyPassword("Synthetic password",hash));
  assert(!await auth.verifyPassword("Wrong",hash));assert(!await auth.verifyPassword("Synthetic password","bad"));
});
test("local default and explicit production reverse-proxy guard",()=>{
  assert.equal(security.deploymentConfig({}).host,"127.0.0.1");
  assert.equal(security.deploymentConfig({}).trustProxy,false);
  assert.throws(()=>security.deploymentConfig({HOST:"0.0.0.0"}));
  assert.throws(()=>security.deploymentConfig({NODE_ENV:"production"}));
  assert.throws(()=>security.deploymentConfig({NODE_ENV:"production",TRUST_PROXY:"true",APP_ORIGIN:"https://test.invalid",SESSION_SECRET:"x".repeat(32)}));
  const config=security.deploymentConfig({NODE_ENV:"production",TRUST_PROXY:"loopback",APP_ORIGIN:"https://test.invalid:443",SESSION_SECRET:"x".repeat(32)});
  assert.equal(config.origin,"https://test.invalid");assert.equal(config.trustProxy,"loopback");
});
test("strict fields, numeric syntax, safe contact and multiline clinical text",()=>{
  for(const invalid of ["1e2","0x10","+1","1.0",true,[],{},-1,2147483648])assert(validation.validateNumber(invalid,"Стаж",0,100,{integer:true}));
  assert.equal(validation.validateNumber("0","Стаж",0,100,{integer:true}),null);
  for(const invalid of ["1e2","0x10","1.234","+1",[]])assert(validation.validateNumber(invalid,"Ціна",0,99999.99,{maxDecimalPlaces:2}));
  assert.equal(validation.validateNumber("123.45","Ціна",0,99999.99,{maxDecimalPlaces:2}),null);
  assert.equal(validation.normalizePhone("+380 (67)1234567"),"+380671234567");
  assert(validation.validatePhone("067)1234567"));
  assert.equal(validation.normalizeEmail("Alias+tag@EXAMPLE.invalid"),"Alias+tag@example.invalid");
  for(const invalid of ["a?bcc=x@example.invalid","a%0A@example.invalid","a@bad..invalid","a@-x.invalid","a@example invalid","a..b@example.invalid"])assert(validation.validateEmail(invalid));
  assert(validation.validateEmail("",true));
  assert.equal(validation.validateOptionalText("line 1\nline 2","Нотатки",50,{multiline:true}),null);
  assert(validation.validateRequiredText("bad\x00name","ПІБ",150));
  assert(validation.validateRequiredText("two\nlines","ПІБ",150));
  assert(validation.validateDate("2031-01-02","Дата",{maxDate:"2030-12-31"}));
  for(const id of ["1junk","1e0",["1"],"2147483648","-1",0])assert(validation.validateId(id,"ID"));
});
test("safe logs never include SQL, params, raw error message/stack or contact details",()=>{
  const emitted=[],old=console.error;
  console.error=(...args)=>emitted.push(args.join(" "));
  try{
    logError("TEST_SCOPE",{code:"ER_DUP_ENTRY",message:"QA_PRIVATE_EMAIL",sql:"QA_PRIVATE_SQL",stack:"QA_PRIVATE_STACK",body:"QA_PRIVATE_BODY"});
    logError("TEST_SCOPE",{code:"QA_PRIVATE_CODE",message:"QA_PRIVATE_MESSAGE"});
  }finally{console.error=old;}
  assert.deepEqual(emitted,["[APP_ERROR] TEST_SCOPE ER_DUP_ENTRY","[APP_ERROR] TEST_SCOPE ERROR"]);
});
