"use strict";
const express=require("express");
const {delayFailedLogin,loginLimiter,safeNext,verifyPassword}=require("../utils/auth");
const {token}=require("../utils/security");
const {serverError}=require("../utils/respond");
const router=express.Router();

function renderLogin(res,options={}){
  return res.status(options.status||200).render("login",{title:"Вхід адміністратора",error:options.error||"",
    enteredLogin:options.enteredLogin||"",next:safeNext(options.next),hideNav:true});
}
router.get("/login",(req,res)=>{
  if(req.session&&req.session.user)return res.redirect("/");
  return renderLogin(res,{next:req.query.next});
});
function blocked(res,retryAfter,next){
  res.set("Retry-After",String(retryAfter));
  return renderLogin(res,{status:429,error:retryAfter<=1?"Забагато одночасних спроб. Спробуйте пізніше.":"Забагато спроб. Спробуйте за "+Math.ceil(retryAfter/60)+" хв.",next});
}
router.post("/login",async(req,res)=>{
  const body=req.body||{};
  const reservation=loginLimiter.reserve(req.ip);
  if(!reservation.allowed)return blocked(res,reservation.retryAfter,body.next);
  const login=typeof body.login==="string"&&body.login.length<=128?body.login.trim():"";
  const password=typeof body.password==="string"&&Buffer.byteLength(body.password,"utf8")<=1024?body.password:"";
  const configuredLogin=(process.env.ADMIN_LOGIN||"admin").trim();
  let success=false,retry=0;
  try{
    // Do the password check for a wrong login too; never log credentials.
    const passwordMatches=await verifyPassword(password,process.env.ADMIN_PASSWORD_HASH||"");
    success=Boolean(login&&login.toLowerCase()===configuredLogin.toLowerCase()&&passwordMatches);
    if(!success)await delayFailedLogin();
  }finally{retry=reservation.finish(success);}
  if(!success){
    if(retry>0)return blocked(res,retry,body.next);
    return renderLogin(res,{status:401,error:"Невірний логін або пароль",next:body.next,enteredLogin:login});
  }
  try{
    await new Promise((resolve,reject)=>req.session.regenerate(err=>err?reject(err):resolve()));
    req.session.user={login:configuredLogin};
    req.session.csrfToken=token(); // rotate at authentication boundary
    await new Promise((resolve,reject)=>req.session.save(err=>err?reject(err):resolve()));
    return res.redirect(safeNext(body.next));
  }catch(err){return serverError(res,err,"LOGIN_SESSION",false);}
});
router.post("/logout",(req,res)=>{
  req.session.destroy(err=>{
    if(err)return serverError(res,err,"LOGOUT_SESSION",false);
    res.clearCookie("connect.sid",{path:"/",httpOnly:true,sameSite:"lax",secure:process.env.NODE_ENV==="production"});
    return res.redirect("/login");
  });
});
module.exports=router;
