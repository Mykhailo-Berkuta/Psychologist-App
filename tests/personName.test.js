"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {personName,personNameValues,validatePersonName}=require("../utils/personName");
const {validateMapping}=require("../database/migrations/003_person_names");

test("one canonical surname-first display without guessing names",()=>{
  assert.deepEqual(personName({last_name:"  де\u00a0  ла Круз ",first_name:"Жан-Люк",patronymic:" "}),
    {last_name:"де ла Круз",first_name:"Жан-Люк",patronymic:null,full_name:"де ла Круз Жан-Люк"});
  assert.deepEqual(personNameValues({last_name:"О’Браєн",first_name:"Jose\u0301",patronymic:"Іванович"}),["О’Браєн","José","Іванович"]);
  for(const last_name of ["О'Коннор","ОʼКоннор","A‑B","Дюпон‐Лежен","李","𐐀"]){
    assert.equal(validatePersonName({last_name,first_name:"А"}),null);
  }
  for(const separator of ["'","’","ʼ","-","‐","‑"]){
    const correctlyPlaced="А"+separator+"Б";
    const good=personName({last_name:correctlyPlaced,first_name:"В"});
    assert.equal(good.last_name,correctlyPlaced,"Preserve each legitimate separator");
    for(const bad of [separator,separator+"А","А"+separator,"А"+separator+separator+"Б","А "+separator+"Б","А"+separator+" Б"]){
      assert.equal(validatePersonName({last_name:bad,first_name:"В"}).field,"last_name",JSON.stringify(bad));
      assert.equal(validatePersonName({last_name:"А",first_name:"Б",patronymic:bad}).field,"patronymic",JSON.stringify(bad));
    }
  }
  for(const bad of ["Аʼ'Б","А’ʼБ","А-ʼБ","Аʼ‑Б"]){
    assert.equal(validatePersonName({last_name:bad,first_name:"В"}).field,"last_name");
  }
  for(const raw of ["","   ",null,12,["Test"],"A1","<name>","\u200bA","A\n","A\tB","-Name","Name-","A--B","A'","A\u2028B"]){
    assert.equal(validatePersonName({last_name:raw,first_name:"А"}).field,"last_name");
  }
  assert.equal(validatePersonName({last_name:"А",first_name:""}).field,"first_name");
  assert.equal(validatePersonName({last_name:"А",first_name:"Б",patronymic:"\n"}).field,"patronymic");
  assert.equal(validatePersonName({last_name:"А".repeat(148),first_name:"Б"}),null);
  assert.equal(validatePersonName({last_name:"А".repeat(149),first_name:"Б"}).field,"first_name");
  assert.equal(validatePersonName({last_name:"А".repeat(147),first_name:"Б",patronymic:"В"}).field,"patronymic");
});
test("migration mapping requires explicit exact roles and unique IDs",()=>{
  const entry={id:1,original_full_name:"old given surname",last_name:"surname",first_name:"given",patronymic:null};
  const data={database:"Synthetic",Client:[entry],Specialist:[entry]};
  assert.equal(validateMapping(data,"Synthetic").Client.get(1).full_name,"surname given");
  assert.throws(()=>validateMapping(data,"Different"),/target/);
  assert.throws(()=>validateMapping({...data,Client:[entry,entry]},"Synthetic"),/duplicate/);
  assert.throws(()=>validateMapping({...data,Client:[{...entry,last_name:" surname "}]},"Synthetic"),/canonical/);
  assert.throws(()=>validateMapping({...data,Client:[{...entry,id:"1"}]},"Synthetic"),/identifier/);
  assert.throws(()=>validateMapping({...data,Client:[{...entry,original_full_name:null}]},"Synthetic"),/Original/);
});
