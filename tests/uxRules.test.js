"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const psf=require("../public/psf");
const calendar=require("../services/calendarService");

test("partial Unicode search and typed range/sort without unsafe coercion",()=>{
  assert.equal(psf.searchMatches(["Олена Пʼятенко","Онлайн"],"п’ят онл"),true);
  assert.equal(psf.searchMatches(["Олена","Онлайн"],"Оле Офлайн"),false);
  assert.equal(psf.searchMatches(["<script>","__proto__"],"<scr __proto__"),true);
  for(const [a,b,dir,sign] of [
    ["","0",1,1],["","0",-1,1],["0","",-1,-1],
    ["-10.50","-2.00",1,-1],["0.00","0",1,0],["9007199254740993.01","9007199254740993.00",1,1],
    ["99.9","99.90",1,0],["10.01","9.99",-1,-1],["NaN","0",1,1]
  ])assert.equal(Math.sign(psf.compareValues(a,b,"num",dir)),sign);
  assert(psf.rangeValid("-2.50","0.00","range"));
  assert(psf.rangeMatches("0",{from:"0",to:"0"},"range"));
  assert(!psf.rangeMatches("",{from:"0",to:"0"},"range"));
  assert(!psf.rangeValid("1.01","1.00","range"));
  assert(!psf.rangeValid("1e3","2000","range"));
  assert(psf.rangeMatches("2028-02-29T23:59:59",{from:"2028-02-29",to:"2028-02-29"},"daterange"));
  assert(!psf.rangeValid("2027-02-29","2027-03-01","daterange"));
  assert(!psf.rangeValid("2028-03-01","2028-02-29","daterange"));
});
test("calendar uses Monday week, bounded Gregorian dates and half-open wall-clock intervals",()=>{
  const week=calendar.parseCalendar({date:"2028-03-01",view:"week",specialist_id:"2"},"2028-02-29");
  assert.equal(week.date,"2028-02-28");
  assert.equal(week.end,"2028-03-06 00:00:00");
  assert.equal(week.specialistId,2);
  assert(calendar.parseCalendar({date:"2027-02-29"},"2027-01-01").error);
  assert(calendar.parseCalendar({date:"2028-04-31"},"2028-01-01").error);
  assert(calendar.parseCalendar({specialist_id:["2"]},"2028-01-01").error);
  assert(calendar.parseCalendar({view:"month"},"2028-01-01").error);
  assert.equal(calendar.parseCalendar({date:"9999-12-30"},"2030-01-01").next,null);
  const c=[{status:"Запланована",start_sql:"2028-02-28 23:30:00",end_sql:"2028-02-29 01:00:00"},{status:"Підтверджена",start_sql:"2028-02-29 09:30:00",end_sql:"2028-02-29 10:30:00"},{status:"Скасована",start_sql:"2028-02-29 11:00:00",end_sql:"2028-02-29 12:00:00"}];
  const gaps=calendar.freeIntervals("2028-02-29",c,"2028-02-28 12:00:00");
  assert.deepEqual(gaps.map(g=>[g.from,g.to]),[["2028-02-29 01:00:00","2028-02-29 09:30:00"],["2028-02-29 10:30:00","2028-03-01 00:00:00"]]);
  assert.equal(calendar.freeIntervals("2028-02-29",c,"2028-02-29 23:59:59").length,0);
  assert.equal(calendar.freeIntervals("2028-02-29",[],"2028-02-29 10:00:00")[0].from,"2028-02-29 10:15:00");
});
