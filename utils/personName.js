"use strict";

// A name is not a unique identifier. Preserve spelling/case, normalize only
// Unicode composition and ordinary horizontal whitespace. Do not infer roles.
const NAME_MAX_LENGTH=150;
const FIELDS=[
  ["last_name","Прізвище",false],
  ["first_name","Ім’я",false],
  ["patronymic","По батькові",true]
];
const forbidden=/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const nameSyntax=/^\p{L}[\p{L}\p{M}]*(?:[ '\u2019\u2010\u2011-]\p{L}[\p{L}\p{M}]*)*$/u;
const length=value=>Array.from(value).length;

function personName(input={}){
  const values={};
  for(const [field,label,optional] of FIELDS){
    const raw=input?.[field];
    if(optional&&(raw==null||raw==="")){values[field]=null;continue;}
    if(typeof raw!=="string")return {field,error:"Вкажіть коректне значення для поля «"+label+"»"};
    // Check controls BEFORE trim; newline/invisible characters must not vanish.
    if(forbidden.test(raw))return {field,error:"Поле «"+label+"» містить недопустимі символи"};
    const value=raw.normalize("NFC").replace(/\p{Zs}+/gu," ").trim();
    if(optional&&!value){values[field]=null;continue;}
    if(!value)return {field,error:"Поле «"+label+"» є обов’язковим"};
    if(length(value)>NAME_MAX_LENGTH)return {field,error:"Поле «"+label+"» не може містити більше ніж 150 символів"};
    // U+02BC is Unicode category Lm (letter), but in a name it is the
    // modifier apostrophe separator. Validate its position exactly like
    // ASCII apostrophe, without changing the saved spelling.
    if(!nameSyntax.test(value.replace(/\u02BC/gu,"'")))return {field,error:"Поле «"+label+"»: використовуйте літери, пробіли, апострофи або дефіси між частинами імені"};
    values[field]=value;
  }
  const full_name=FIELDS.map(([field])=>values[field]).filter(value=>value!==null).join(" ");
  if(length(full_name)>NAME_MAX_LENGTH)return {field:values.patronymic===null?"first_name":"patronymic",error:"Повне ім’я не може містити більше ніж 150 символів разом із пробілами"};
  return {...values,full_name};
}
function validatePersonName(body){
  const result=personName(body);
  return result.error?{error:result.error,field:result.field}:null;
}
function personNameValues(body){
  const result=personName(body);
  if(result.error)throw new Error("Unvalidated person name");
  return [result.last_name,result.first_name,result.patronymic];
}

module.exports={personName,validatePersonName,personNameValues,NAME_MAX_LENGTH};
