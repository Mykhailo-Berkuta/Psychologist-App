"use strict";
const crypto=require("node:crypto");
const {wantsJson}=require("./auth");
const SAFE_METHODS=new Set(["GET","HEAD","OPTIONS"]);
const TOKEN_PATTERN=/^[0-9a-f]{64}$/;
function token(){return crypto.randomBytes(32).toString("hex");}
function validToken(value){return typeof value==="string"&&TOKEN_PATTERN.test(value);}
function equalToken(expected,actual){
  return validToken(expected)&&validToken(actual)&&crypto.timingSafeEqual(Buffer.from(expected,"hex"),Buffer.from(actual,"hex"));
}
function ensureToken(req,res){
  if(!validToken(req.session.csrfToken))req.session.csrfToken=token();
  res.locals.csrfToken=req.session.csrfToken;
  return req.session.csrfToken;
}
// Canonical HTTP origin, optionally pinned by deployment configuration.
function canonicalOrigin(value){
  if(typeof value!=="string"||/[\x00-\x20\x7f\\]/.test(value))return null;
  try{
    const url=new URL(value);
    if(!["http:","https:"].includes(url.protocol)||url.username||url.password||url.pathname!=="/"||url.search||url.hash)return null;
    return url.origin;
  }catch{return null;}
}
function originAllowed(req,configuredOrigin){
  const site=req.get("Sec-Fetch-Site");
  if(site!==undefined&&!["same-origin","none"].includes(String(site).toLowerCase()))return false;
  const expected=configuredOrigin||canonicalOrigin(req.protocol+"://"+req.get("Host"));
  if(!expected)return false;
  const origin=req.get("Origin");
  if(origin!==undefined)return canonicalOrigin(origin)===expected;
  const referer=req.get("Referer");
  if(referer!==undefined){
    try{
      const url=new URL(referer);
      return ["http:","https:"].includes(url.protocol)&&!url.username&&!url.password&&url.origin===expected;
    }catch{return false;}
  }
  return true; // Non-browser/API requests still require the session token.
}
function safeRequestError(req,res,status,error){
  if(wantsJson(req))return res.status(status).json({error});
  const title=status===500?"Внутрішня помилка сервера":status===403?"Запит відхилено":status===401?"Потрібний вхід":"Некоректний запит";
  return res.status(status).render("error",{title,message:error,hideNav:!req.session?.user});
}
function csrfProtection(configuredOrigin=null){
  return (req,res,next)=>{
    const authenticated=Boolean(req.session?.user);
    const loginPath=/^\/login\/?$/i.test(req.path);
    // Do not create sessions for anonymous unknown GETs/static resources.
    if(SAFE_METHODS.has(req.method)){
      if(req.session&&(authenticated||loginPath))ensureToken(req,res);
      return next();
    }
    // Protected mutations with expired/missing login must return 401, not a
    // confusing token error. The login itself is always CSRF-protected.
    if(!loginPath&&!authenticated)return res.status(401).json({error:"Сесію завершено. Увійдіть знову.",login:"/login"});
    const expected=req.session?.csrfToken;
    const header=req.get("X-CSRF-Token"),bodyToken=req.body?._csrf;
    const supplied=header===undefined?bodyToken:header;
    const bothOK=header===undefined||bodyToken===undefined||equalToken(header,bodyToken);
    if(!originAllowed(req,configuredOrigin)||!bothOK||!equalToken(expected,supplied)){
      return safeRequestError(req,res,403,"Захисний токен не підтверджено. Оновіть сторінку та повторіть дію.");
    }
    res.locals.csrfToken=expected;
    if(req.body&&Object.hasOwn(req.body,"_csrf"))delete req.body._csrf;
    return next();
  };
}
function securityHeaders({production=false}={}){
  return (req,res,next)=>{
    const nonce=crypto.randomBytes(18).toString("base64");
    res.locals.cspNonce=nonce;
    res.set({
      "Content-Security-Policy":"default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; "+
        "object-src 'none'; script-src 'self' 'nonce-"+nonce+"'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; "+
        "img-src 'self' data:; font-src 'self'; connect-src 'self'",
      "X-Content-Type-Options":"nosniff","X-Frame-Options":"DENY",
      "Referrer-Policy":"same-origin","Permissions-Policy":"camera=(), microphone=(), geolocation=(), payment=(), usb=()",
      "Cross-Origin-Opener-Policy":"same-origin"
    });
    if(production&&req.secure)res.set("Strict-Transport-Security","max-age=31536000");
    return next();
  };
}
function validateBody(req,res,next){
  if(SAFE_METHODS.has(req.method))return next();
  const bodyPresent=Number(req.get("Content-Length")||0)>0||req.get("Transfer-Encoding")!==undefined;
  if(bodyPresent&&!req.is("application/json")&&!req.is("application/x-www-form-urlencoded")){
    return safeRequestError(req,res,415,"Непідтримуваний формат запиту.");
  }
  if(req.body===undefined)req.body=Object.create(null);
  if(!req.body||typeof req.body!=="object"||Array.isArray(req.body)){
    return safeRequestError(req,res,400,"Вкажіть коректні дані запиту.");
  }
  // Reject suspicious property names before any controller sees them.
  if(Object.keys(req.body).some(key=>key==="__proto__"||key==="constructor"||key==="prototype")){
    return safeRequestError(req,res,400,"Некоректні поля запиту.");
  }
  return next();
}
function deploymentConfig(env){
  const production=env.NODE_ENV==="production";
  const host=env.HOST||"127.0.0.1";
  if(!["localhost","127.0.0.1","::1"].includes(host))throw new Error("Сервер має слухати тільки локальний HOST (127.0.0.1, localhost або ::1).");
  const origin=env.APP_ORIGIN?canonicalOrigin(env.APP_ORIGIN):null;
  if(env.APP_ORIGIN&&!origin)throw new Error("APP_ORIGIN має містити лише коректний HTTP(S) origin без шляху.");
  if(env.TRUST_PROXY&&env.TRUST_PROXY!=="loopback")throw new Error("Допустиме значення TRUST_PROXY: loopback.");
  if(production&&(env.TRUST_PROXY!=="loopback"||!origin?.startsWith("https://")||String(env.SESSION_SECRET||"").length<32))throw new Error("Production потребує HTTPS origin, TRUST_PROXY=loopback та SESSION_SECRET щонайменше 32 символи.");
  return {production,host,origin,trustProxy:production?"loopback":false};
}
module.exports={token,validToken,equalToken,ensureToken,canonicalOrigin,originAllowed,csrfProtection,securityHeaders,validateBody,safeRequestError,SAFE_METHODS,deploymentConfig};
