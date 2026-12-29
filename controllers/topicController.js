"use strict";
const {runDBCommand}=require("../db/connection");
const {serverError}=require("../utils/respond");
const {isFkRestrict}=require("../db/errors");
const {isBusinessError,id,transaction,fail}=require("../services/businessRules");
const {wantsJson}=require("../utils/auth");
const {validateRequiredText,validateOptionalText,firstFieldError,optionalText}=require("../utils/validation");
const duplicate={error:"Тема з такою назвою вже існує",field:"topic_name"};
const suggestedCategories=["Емоційний стан","Стосунки","Робота","Саморозвиток","Сім'я","Життєві зміни"];
async function getCategories(){
  const rows=await runDBCommand("SELECT DISTINCT category FROM Topic WHERE category IS NOT NULL AND TRIM(category)<>'' ORDER BY category");
  return [...new Set([...suggestedCategories,...rows.map(row=>row.category)])];
}
function validate(body={}){
  return firstFieldError([
    ["topic_name",()=>validateRequiredText(body.topic_name,"Назва теми",150)],
    ["category",()=>validateOptionalText(body.category,"Категорія",100)],
    ["description",()=>validateOptionalText(body.description,"Опис",4000,{multiline:true})]
  ]);
}
const fields=body=>[body.topic_name.trim(),optionalText(body.category),optionalText(body.description)];
async function addError(req,res,status,error){
  if(wantsJson(req))return res.status(status).json(error);
  return res.status(status).render("add_topic",{categories:await getCategories(),formData:req.body||{},error:error.error,errorField:error.field});
}
exports.getTopics=async(req,res,next)=>{
  try{
    const topics=await runDBCommand(`SELECT t.topic_id,t.topic_name,t.category,t.description,t.is_archived,COUNT(ct.consultation_id) AS consultation_count
      FROM Topic t LEFT JOIN ConsultationTopic ct ON ct.topic_id=t.topic_id
      GROUP BY t.topic_id,t.topic_name,t.category,t.description,t.is_archived ORDER BY t.topic_name`);
    return res.render("topics",{topics});
  }catch(err){next(err);}
};
exports.showAddForm=async(req,res,next)=>{
  try{return res.render("add_topic",{categories:await getCategories(),formData:{},error:null,errorField:null});}catch(err){next(err);}
};
exports.addTopic=async(req,res,next)=>{
  try{
    const error=validate(req.body);if(error)return await addError(req,res,400,error);
    await runDBCommand("INSERT INTO Topic(topic_name,category,description) VALUES(?,?,?)",fields(req.body));
    return res.redirect("/topics");
  }catch(err){if(err.code==="ER_DUP_ENTRY")return await addError(req,res,409,duplicate);return next(err);}
};
exports.showEditForm=async(req,res,next)=>{
  try{
    const rows=await runDBCommand("SELECT * FROM Topic WHERE topic_id=?",[id(req.params.id,"Тема")]);
    if(!rows.length)return res.status(404).render("error",{title:"Тему не знайдено",message:"Цього запису немає."});
    return res.render("edit_topic",{topic:rows[0],categories:await getCategories()});
  }catch(err){if(isBusinessError(err))return res.status(err.statusCode).render("error",{title:"Некоректна тема",message:err.message});return next(err);}
};
exports.updateTopic=async(req,res)=>{
  try{
    const topicId=id(req.params.id,"Тема"),error=validate(req.body);
    if(error)return res.status(400).json(error);
    await transaction(async conn=>{
      const rows=await conn.query("SELECT topic_id FROM Topic WHERE topic_id=? FOR UPDATE",[topicId]);
      if(!rows.length)fail(404,"Тему не знайдено");
      await conn.query("UPDATE Topic SET topic_name=?,category=?,description=? WHERE topic_id=?",[...fields(req.body),topicId]);
    });
    return res.json({redirect:"/topics"});
  }catch(err){
    if(err.code==="ER_DUP_ENTRY")return res.status(409).json(duplicate);
    if(isBusinessError(err))return res.status(err.statusCode).json({error:err.message,field:err.field});
    return serverError(res,err,"TOPIC_UPDATE",true);
  }
};
exports.deleteTopic=async(req,res)=>{
  try{
    const result=await runDBCommand("DELETE FROM Topic WHERE topic_id=?",[id(req.params.id,"Тема")]);
    if(!result.affectedRows)fail(404,"Тему не знайдено");
    return res.json({redirect:"/topics"});
  }catch(err){
    if(isFkRestrict(err))return res.status(409).json({error:"Тема має історію консультацій. Заархівуйте її замість видалення."});
    if(isBusinessError(err))return res.status(err.statusCode).json({error:err.message,field:err.field});
    return serverError(res,err,"TOPIC_DELETE",true);
  }
};
exports.setArchive=async(req,res)=>{
  try{
    const topicId=id(req.params.id,"Тема"),archived=req.body?.archived;
    if(typeof archived!=="boolean")fail(400,"Оберіть стан архіву","archived");
    await transaction(async conn=>{
      const rows=await conn.query("SELECT topic_id FROM Topic WHERE topic_id=? FOR UPDATE",[topicId]);
      if(!rows.length)fail(404,"Тему не знайдено");
      await conn.query("UPDATE Topic SET is_archived=? WHERE topic_id=?",[archived?1:0,topicId]);
    });
    return res.json({redirect:"/topics",message:archived?"Тему заархівовано":"Тему відновлено"});
  }catch(err){if(isBusinessError(err))return res.status(err.statusCode).json({error:err.message,field:err.field});return serverError(res,err,"TOPIC_ARCHIVE",true);}
};
