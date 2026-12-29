"use strict";
const {runDBCommand}=require("../db/connection");
const {serverError}=require("../utils/respond");
const {isFkRestrict}=require("../db/errors");
const {isBusinessError,id,transaction,fail,cents,decimal,FORM_PRICE_MAX}=require("../services/businessRules");
const {wantsJson}=require("../utils/auth");
const {validateRequiredText,validateOptionalText,validateEnum,validateNumber,firstFieldError,optionalText}=require("../utils/validation");
const duplicate={error:"Послуга з такою назвою та форматом уже існує",field:"service_name"};

function validate(body={}){
  return firstFieldError([
    ["service_name",()=>validateRequiredText(body.service_name,"Назва послуги",150)],
    ["format",()=>validateEnum(body.format,["Онлайн","Офлайн"],"Формат")],
    ["duration_min",()=>validateNumber(body.duration_min,"Тривалість",1,480,{integer:true})],
    ["price",()=>validateNumber(body.price,"Ціна",0,99999.99,{maxDecimalPlaces:2})],
    ["description",()=>validateOptionalText(body.description,"Опис",255,{multiline:true})]
  ]);
}
const fields=body=>[body.service_name.trim(),body.format,Number(body.duration_min),decimal(cents(body.price,{max:FORM_PRICE_MAX,label:"Ціна"})),optionalText(body.description)];
function addError(req,res,status,error){
  if(wantsJson(req))return res.status(status).json(error);
  return res.status(status).render("add_service",{formData:req.body||{},error:error.error,errorField:error.field});
}
exports.getServices=async(req,res,next)=>{
  try{const services=await runDBCommand(`SELECT s.*,(SELECT COUNT(*) FROM Consultation c WHERE c.service_id=s.service_id) AS consultation_count
    FROM ServiceType s ORDER BY s.service_name,s.format,s.service_id`);res.render("services",{services});}
  catch(err){next(err);}
};
exports.showAddForm=(req,res)=>res.render("add_service",{formData:{},error:null,errorField:null});
exports.addService=async(req,res,next)=>{
  try{
    const error=validate(req.body);if(error)return addError(req,res,400,error);
    await runDBCommand("INSERT INTO ServiceType(service_name,format,duration_min,price,description) VALUES(?,?,?,?,?)",fields(req.body));
    return res.redirect("/services");
  }catch(err){
    if(err.code==="ER_DUP_ENTRY")return addError(req,res,409,duplicate);
    if(isBusinessError(err))return addError(req,res,err.statusCode,{error:err.message,field:err.field});
    return next(err);
  }
};
exports.showEditForm=async(req,res,next)=>{
  try{
    const rows=await runDBCommand("SELECT * FROM ServiceType WHERE service_id=?",[id(req.params.id,"Послуга")]);
    if(!rows.length)return res.status(404).render("error",{title:"Послугу не знайдено",message:"Цього запису немає."});
    return res.render("edit_service",{service:rows[0]});
  }catch(err){if(isBusinessError(err))return res.status(err.statusCode).render("error",{title:"Некоректна послуга",message:err.message});return next(err);}
};
exports.updateService=async(req,res)=>{
  try{
    const serviceId=id(req.params.id,"Послуга"),error=validate(req.body);
    if(error)return res.status(400).json(error);
    await transaction(async conn=>{
      const rows=await conn.query("SELECT service_id FROM ServiceType WHERE service_id=? FOR UPDATE",[serviceId]);
      if(!rows.length)fail(404,"Послугу не знайдено");
      await conn.query("UPDATE ServiceType SET service_name=?,format=?,duration_min=?,price=?,description=? WHERE service_id=?",[...fields(req.body),serviceId]);
    });
    return res.json({redirect:"/services"});
  }catch(err){
    if(err.code==="ER_DUP_ENTRY")return res.status(409).json(duplicate);
    if(isBusinessError(err))return res.status(err.statusCode).json({error:err.message,field:err.field});
    return serverError(res,err,"SERVICE_UPDATE",true);
  }
};
exports.deleteService=async(req,res)=>{
  try{
    const result=await runDBCommand("DELETE FROM ServiceType WHERE service_id=?",[id(req.params.id,"Послуга")]);
    if(!result.affectedRows)fail(404,"Послугу не знайдено");
    return res.json({redirect:"/services"});
  }catch(err){
    if(isFkRestrict(err))return res.status(409).json({error:"Послуга має історію консультацій. Заархівуйте її замість видалення."});
    if(isBusinessError(err))return res.status(err.statusCode).json({error:err.message,field:err.field});
    return serverError(res,err,"SERVICE_DELETE",true);
  }
};
exports.setArchive=async(req,res)=>{
  try{
    const serviceId=id(req.params.id,"Послуга"),archived=req.body?.archived;
    if(typeof archived!=="boolean")fail(400,"Оберіть стан архіву","archived");
    await transaction(async conn=>{
      const rows=await conn.query("SELECT service_id FROM ServiceType WHERE service_id=? FOR UPDATE",[serviceId]);
      if(!rows.length)fail(404,"Послугу не знайдено");
      await conn.query("UPDATE ServiceType SET is_archived=? WHERE service_id=?",[archived?1:0,serviceId]);
    });
    return res.json({redirect:"/services",message:archived?"Послугу заархівовано":"Послугу відновлено"});
  }catch(err){
    if(isBusinessError(err))return res.status(err.statusCode).json({error:err.message,field:err.field});
    return serverError(res,err,"SERVICE_ARCHIVE",true);
  }
};
