"use strict";

const crypto=require("node:crypto");
const {promisify}=require("node:util");
const scrypt=promisify(crypto.scrypt);

const HASH=/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/i;
function validPasswordHash(value){return typeof value==="string"&&HASH.test(value);}

async function verifyPassword(password,stored){
  if(typeof password!=="string"||!password||Buffer.byteLength(password,"utf8")>1024||!validPasswordHash(stored))return false;
  const [,salt,digest]=stored.split("$");
  try{
    const actual=await scrypt(password,Buffer.from(salt,"hex"),64);
    return crypto.timingSafeEqual(Buffer.from(actual),Buffer.from(digest,"hex"));
  }catch{return false;}
}

// No protocol-relative URL, backslash, raw/encoded controls or normalization
// to an external origin. Only return the canonical local path.
function safeNext(value){
  if(typeof value!=="string"||value.length>2048||!value.startsWith("/")||value.startsWith("//")||/[\x00-\x1f\x7f\\]/.test(value))return "/";
  try{
    const decoded=decodeURIComponent(value);
    if(decoded.startsWith("//")||/[\x00-\x1f\x7f\\]/.test(decoded))return "/";
    const local="http://psychologist.invalid",url=new URL(value,local);
    if(url.origin!==local||url.pathname.startsWith("//"))return "/";
    return url.pathname+url.search+url.hash;
  }catch{return "/";}
}
function wantsJson(req){
  return req.method!=="GET"&&req.method!=="HEAD"&&req.method!=="OPTIONS"&&Boolean(req.is("application/json")||req.get("X-Requested-With")==="fetch")||
    Boolean(req.xhr||String(req.get("Accept")||"").includes("application/json"));
}
function requireAuth(req,res,next){
  if(req.session&&req.session.user)return next();
  if(req.method!=="GET"&&req.method!=="HEAD"||wantsJson(req)){
    return res.status(401).json({error:"Сесію завершено. Увійдіть знову.",login:"/login"});
  }
  return res.redirect("/login?next="+encodeURIComponent(safeNext(req.originalUrl)));
}

// Reserve attempts before expensive asynchronous scrypt. Expire partial
// attempts; cap the IP map and concurrent work. No attacker-controlled keys
// or credentials are logged, and no global trust of forwarding headers.
function createLoginLimiter({now=Date.now,maxAttempts=5,windowMs=5*60*1000,maxKeys=2048,maxConcurrent=4}={}){
  const records=new Map();let active=0;
  const retrySeconds=until=>Math.max(1,Math.ceil((until-now())/1000));
  function prune(time){
    for(const [key,record] of records)if(record.pending===0&&record.until<=time)records.delete(key);
  }
  function reserve(ip){
    const time=now();prune(time);
    const key=String(ip||"unknown").slice(0,128);
    let r=records.get(key);
    if(r&&r.attempts>=maxAttempts&&r.until>time)return {allowed:false,retryAfter:retrySeconds(r.until)};
    if(active>=maxConcurrent)return {allowed:false,retryAfter:1};
    if(!r&&records.size>=maxKeys)return {allowed:false,retryAfter:1};
    if(!r){r={attempts:0,pending:0,until:time+windowMs};records.set(key,r);}
    r.attempts++;r.pending++;active++;
    if(r.attempts>=maxAttempts)r.until=time+windowMs;
    let finished=false;
    return {allowed:true,finish(success){
      if(finished)return 0;finished=true;active--;r.pending--;
      if(success){
        if(r.pending===0)records.delete(key);
        else {r.attempts=r.pending;r.until=now()+windowMs;}
        return 0;
      }
      return r.attempts>=maxAttempts?retrySeconds(r.until):0;
    }};
  }
  return {reserve, size:()=>records.size, active:()=>active};
}
const loginLimiter=createLoginLimiter();
function delayFailedLogin(){return new Promise(resolve=>setTimeout(resolve,300));}
module.exports={validPasswordHash,verifyPassword,safeNext,wantsJson,requireAuth,createLoginLimiter,loginLimiter,delayFailedLogin};
