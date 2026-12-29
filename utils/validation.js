"use strict";

function hasControls(value,multiline=false){
  return (multiline?/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/:/[\x00-\x1f\x7f-\x9f]/).test(value);
}
function validateRequiredText(value,label,maxLength,options={}){
  if(typeof value!=="string")return value==null?label+" не може бути порожнім":label+" має бути текстом";
  const text=value.trim();
  if(!text)return label+" не може бути порожнім";
  if(hasControls(text,options.multiline))return label+" містить недопустимі символи";
  return text.length>maxLength?label+" не може містити більше ніж "+maxLength+" символів":null;
}
function validateOptionalText(value,label,maxLength,options={}){
  if(value==null||value==="")return null;
  if(typeof value!=="string")return label+" має бути текстом";
  const text=value.trim();
  if(hasControls(text,options.multiline))return label+" містить недопустимі символи";
  return text.length>maxLength?label+" не може містити більше ніж "+maxLength+" символів":null;
}
function validatePhone(value){
  if(typeof value!=="string")return "Телефон має бути текстом";
  const phone=value.trim(),digits=phone.replace(/\D/g,"");
  if(phone.length>20)return "Телефон не може містити більше ніж 20 символів";
  let depth=0,groupDigits=0,balanced=true;
  for(const char of phone){
    if(char==="("){if(depth)balanced=false;depth++;groupDigits=0;}
    else if(char===")"){if(depth!==1||!groupDigits)balanced=false;depth--;}
    else if(depth&&/\d/.test(char))groupDigits++;
  }
  if(!/^\+?[0-9() -]+$/.test(phone)||digits.length<10||digits.length>13||depth!==0||!balanced)
    return "Телефон має містити 10–13 цифр, пробіли, парні дужки, дефіси та необов'язковий «+» на початку";
  return null;
}
// Normalize only known presentation characters; never infer country code or
// turn a local number into an international number.
function normalizePhone(value){
  if(validatePhone(value))throw new Error("Unvalidated phone");
  const phone=value.trim();
  return (phone.startsWith("+")?"+":"")+phone.replace(/\D/g,"");
}
function validateEmail(value,required=false){
  const invalid="Вкажіть коректну адресу електронної пошти";
  if(value==null||value==="")return required?invalid:null;
  if(typeof value!=="string")return invalid;
  const email=value.trim();
  if(!email)return required?invalid:null;
  if(email.length>255||hasControls(email))return invalid;
  const parts=email.split("@");
  if(parts.length!==2)return invalid;
  const [local,domain]=parts;
  // Conservative, mailto-safe single mailbox. Allow normal '+' aliases;
  // exclude URI query/fragment/percent escapes and header-like characters.
  if(local.length>64||!/^[-\p{L}\p{N}._+']+$/u.test(local)||local.startsWith(".")||local.endsWith(".")||local.includes(".."))return invalid;
  const labels=domain.split(".");
  if(labels.length<2||labels.some(label=>label.length<1||label.length>63||!/^[-\p{L}\p{N}]+$/u.test(label)||label.startsWith("-")||label.endsWith("-")))return invalid;
  return null;
}
function normalizeEmail(value){
  if(value==null||typeof value==="string"&&!value.trim())return null;
  if(validateEmail(value))throw new Error("Unvalidated email");
  const [local,domain]=value.trim().split("@");
  return local+"@"+domain.toLowerCase();
}
function optionalText(value){return typeof value==="string"?value.trim()||null:null;}
function validateEnum(value,allowed,label,optional=false){
  if(optional&&(value==null||value===""))return null;
  return typeof value==="string"&&allowed.includes(value)?null:"Оберіть коректне значення для поля «"+label+"»";
}
function validateNumber(value,label,min,max,options={}){
  if(typeof value!=="string"&&typeof value!=="number")return "Поле «"+label+"» має бути числом";
  const raw=String(value).trim();
  if(!raw)return "Поле «"+label+"» є обов'язковим";
  const pattern=options.integer?/^\d+$/:options.maxDecimalPlaces!=null?new RegExp("^\\d+(?:\\.\\d{1,"+options.maxDecimalPlaces+"})?$"):/^\d+(?:\.\d+)?$/;
  if(!pattern.test(raw))return options.integer?"Поле «"+label+"» має бути цілим числом":"Поле «"+label+"» має бути десятковим числом"+(options.maxDecimalPlaces!=null?" (до "+options.maxDecimalPlaces+" знаків після крапки)":"");
  const number=Number(raw);
  if(!Number.isFinite(number)||options.integer&&!Number.isSafeInteger(number)||number<min||number>max)return "Поле «"+label+"» має бути від "+min+" до "+max;
  return null;
}
function isValidDate(date){
  if(typeof date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(date)||+date.slice(0,4)<1000)return false;
  const parsed=new Date(date+"T00:00:00.000Z");
  return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,10)===date;
}
function localDateString(date=new Date()){
  const pad=value=>String(value).padStart(2,"0");
  return date.getFullYear()+"-"+pad(date.getMonth()+1)+"-"+pad(date.getDate());
}
function validateDate(value,label,options={}){
  if(value!=null&&typeof value!=="string")return "Вкажіть коректну дату для поля «"+label+"»";
  const date=value==null?"":value.trim();
  if(!date)return options.required?label+" є обов'язковою":null;
  if(!isValidDate(date))return "Вкажіть коректну дату для поля «"+label+"»";
  if(options.minDate&&date<options.minDate)return label+" не може бути раніше "+options.minDate;
  const upper=options.maxDate||(options.maxToday?localDateString():null);
  if(upper&&date>upper)return label+" не може бути в майбутньому";
  return null;
}
function parseLocalDateTime(value){
  if(typeof value!=="string")return null;
  const match=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if(!match)return null;
  const [,y,m,d,h,n,s="00"]=match;
  if(!isValidDate(y+"-"+m+"-"+d)||+h>23||+n>59||+s>59)return null;
  const date=new Date(0);date.setFullYear(+y,+m-1,+d);date.setHours(+h,+n,+s,0);
  return date.getFullYear()===+y&&date.getMonth()===+m-1&&date.getDate()===+d&&date.getHours()===+h&&date.getMinutes()===+n?date:null;
}
function validateDateTime(value,label){return parseLocalDateTime(value)?null:"Вкажіть коректну дату й час для поля «"+label+"»";}
function validateConsultationTiming(value,status){
  const date=parseLocalDateTime(value);if(!date)return "Вкажіть коректну дату й час консультації";
  const now=Date.now();
  if(status==="Проведена"&&date.getTime()>now)return "Проведена консультація не може бути в майбутньому";
  if(status==="Запланована"&&date.getTime()<now)return "Запланована консультація не може бути в минулому";
  return null;
}
function validateId(value,label,optional=false){
  if(optional&&(value==null||value===""))return null;
  if((typeof value!=="string"&&typeof value!=="number")||!/^\d+$/.test(String(value))||!Number.isSafeInteger(Number(value))||Number(value)<1||Number(value)>2147483647)
    return "Оберіть коректне значення для поля «"+label+"»";
  return null;
}
function numericParam(req,res,next,value){
  const error=validateId(value,"Ідентифікатор");
  if(error){
    if(req.method!=="GET"&&req.method!=="HEAD"||req.get("X-Requested-With")==="fetch"||String(req.get("Accept")||"").includes("application/json"))
      return res.status(400).json({error,field:"id"});
    return res.status(400).render("error",{title:"Некоректний ідентифікатор",message:error});
  }
  req.params.id=String(Number(value));return next();
}
function firstFieldError(fields){
  for(const [field,validate] of fields){const error=validate();if(error)return {error,field};}
  return null;
}
module.exports={validateRequiredText,validateOptionalText,validatePhone,normalizePhone,validateEmail,normalizeEmail,optionalText,
  validateEnum,validateNumber,validateDate,validateDateTime,validateConsultationTiming,validateId,numericParam,firstFieldError,isValidDate,localDateString};
