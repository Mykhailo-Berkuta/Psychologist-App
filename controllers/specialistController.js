"use strict";
const {runDBCommand}=require("../db/connection");
const {transaction,isBusinessError,fail,id}=require("../services/businessRules");
const {checkDeactivation}=require("../services/bookingService");
const {syncRemindersForSpecialist}=require("../services/reminderService");
const {serverError}=require("../utils/respond");
const {isFkRestrict}=require("../db/errors");
const {wantsJson}=require("../utils/auth");
const {validateRequiredText,validatePhone,normalizePhone,validateEmail,normalizeEmail,validateNumber,validateEnum,firstFieldError}=require("../utils/validation");
const {validatePersonName,personNameValues}=require("../utils/personName");
const statuses=["Працює","У відпустці","Не працює"];
function validate(body={}){
  return validatePersonName(body)||firstFieldError([
    ["specialization",()=>validateRequiredText(body.specialization,"Спеціалізація",150)],
    ["education",()=>validateRequiredText(body.education,"Освіта",255)],
    ["experience_years",()=>validateNumber(body.experience_years,"Стаж",0,100,{integer:true})],
    ["phone",()=>validatePhone(body.phone)],
    ["email",()=>validateEmail(body.email)],
    ["status",()=>validateEnum(body.status,statuses,"Статус")]
  ]);
}
const fields=body=>[...personNameValues(body),body.specialization.trim(),body.education.trim(),Number(body.experience_years),normalizePhone(body.phone),normalizeEmail(body.email),body.status];
function addError(req,res,status,error){
  if(wantsJson(req))return res.status(status).json(error);
  return res.status(status).render("add_specialist",{formData:req.body||{},error:error.error,errorField:error.field});
}
exports.getSpecialists=async(req,res,next)=>{
  try{
    const specialists=await runDBCommand(`SELECT s.specialist_id,s.full_name,s.specialization,s.education,s.experience_years,s.phone,s.email,s.status,
      COUNT(c.consultation_id) AS consultation_count FROM Specialist s LEFT JOIN Consultation c ON c.specialist_id=s.specialist_id
      GROUP BY s.specialist_id,s.full_name,s.specialization,s.education,s.experience_years,s.phone,s.email,s.status ORDER BY s.full_name,s.specialist_id`);
    return res.render("specialists",{specialists});
  }catch(err){next(err);}
};
exports.showAddForm=(req,res)=>res.render("add_specialist",{formData:{},error:null,errorField:null});
exports.addSpecialist=async(req,res,next)=>{
  try{
    const error=validate(req.body);if(error)return addError(req,res,400,error);
    await runDBCommand("INSERT INTO Specialist(last_name,first_name,patronymic,specialization,education,experience_years,phone,email,status) VALUES(?,?,?,?,?,?,?,?,?)",fields(req.body));
    return res.redirect("/specialists");
  }catch(err){if(err.code==="ER_CHECK_CONSTRAINT_VIOLATED")return addError(req,res,400,{error:"Дані порушують обмеження бази даних"});return next(err);}
};
exports.showEditForm=async(req,res,next)=>{
  try{
    const rows=await runDBCommand("SELECT * FROM Specialist WHERE specialist_id=?",[id(req.params.id,"Психолог")]);
    if(!rows.length)return res.status(404).render("error",{title:"Психолога не знайдено",message:"Цього запису немає."});
    return res.render("edit_specialist",{specialist:rows[0]});
  }catch(err){if(isBusinessError(err))return res.status(err.statusCode).render("error",{title:"Некоректний психолог",message:err.message});return next(err);}
};
exports.updateSpecialist=async(req,res)=>{
  try{
    const specialistId=id(req.params.id,"Психолог"),error=validate(req.body);
    if(error)return res.status(400).json(error);
    const values=fields(req.body),status=req.body.status;
    await transaction(async conn=>{
      const [old]=await conn.query("SELECT full_name,status FROM Specialist WHERE specialist_id=? FOR UPDATE",[specialistId]);
      if(!old)fail(404,"Психолога не знайдено");
      if(status!=="Працює"&&old.status!==status)await checkDeactivation(conn,"specialist_id",specialistId);
      await conn.query("UPDATE Specialist SET last_name=?,first_name=?,patronymic=?,specialization=?,education=?,experience_years=?,phone=?,email=?,status=? WHERE specialist_id=?",[...values,specialistId]);
      const [current]=await conn.query("SELECT full_name FROM Specialist WHERE specialist_id=?",[specialistId]);
      if(old.full_name!==current.full_name)await syncRemindersForSpecialist(conn,specialistId);
    });
    return res.json({redirect:"/specialists"});
  }catch(err){
    if(err.code==="ER_CHECK_CONSTRAINT_VIOLATED")return res.status(400).json({error:"Дані порушують обмеження бази даних"});
    if(isBusinessError(err))return res.status(err.statusCode).json({error:err.message,field:err.field});
    return serverError(res,err,"SPECIALIST_UPDATE",true);
  }
};
exports.deleteSpecialist=async(req,res)=>{
  try{
    const result=await runDBCommand("DELETE FROM Specialist WHERE specialist_id=?",[id(req.params.id,"Психолог")]);
    if(!result.affectedRows)fail(404,"Психолога не знайдено");
    return res.json({redirect:"/specialists"});
  }catch(err){
    if(isFkRestrict(err))return res.status(409).json({error:"Неможливо видалити психолога: у нього є консультації. Змініть статус на «Не працює»."});
    if(isBusinessError(err))return res.status(err.statusCode).json({error:err.message,field:err.field});
    return serverError(res,err,"SPECIALIST_DELETE",true);
  }
};
