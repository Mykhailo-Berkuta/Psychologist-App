"use strict";

const DAY = 86400000, QUARTER = 15 * 60000;
const OCCUPIED = new Set(["Запланована","Підтверджена","Проведена","Неявка"]);
function dateOnly(value) {
  if(typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || +value.slice(0,4)<1000) return null;
  const time=Date.parse(value+"T00:00:00Z");
  return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===value ? time : null;
}
function wallTime(value) {
  if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(value))return null;
  const canonical=value.replace(" ","T");
  const parsed=Date.parse(canonical+"Z");
  return Number.isFinite(parsed)&&new Date(parsed).toISOString().slice(0,19)===canonical?parsed:null;
}
function dayString(time){
  if(!Number.isFinite(time))return null;
  const d=new Date(time);
  if(d.getUTCFullYear()<1000||d.getUTCFullYear()>9999)return null;
  return d.toISOString().slice(0,10);
}
const sqlString=time=>new Date(time).toISOString().slice(0,19).replace("T"," ");
const localInput=time=>new Date(time).toISOString().slice(0,16);
function parseCalendar(query,today) {
  const view=query.view===undefined?"day":query.view;
  const date=query.date===undefined?today:query.date;
  const raw=query.specialist_id===undefined?"":query.specialist_id;
  if(!["day","week"].includes(view))return {error:"Оберіть режим «День» або «Тиждень»."};
  const selected=dateOnly(date);
  if(selected==null)return {error:"Вкажіть коректну дату розкладу."};
  if(typeof raw!=="string"||!(raw===""||(/^\d+$/.test(raw)&&+raw>0&&+raw<=2147483647)))return {error:"Оберіть коректного психолога."};
  const specialistId=raw?Number(raw):null;
  const start=view==="week"?selected-((new Date(selected).getUTCDay()+6)%7)*DAY:selected;
  const length=view==="week"?7:1,end=start+length*DAY;
  if(!dayString(start)||!dayString(end))return {error:"Обраний період виходить за межі календаря."};
  return {view,date:dayString(start),start:sqlString(start),end:sqlString(end),
    days:Array.from({length},(_,i)=>dayString(start+i*DAY)),
    previous:dayString(start-length*DAY),next:dayString(end+length*DAY)?dayString(end):null,specialistId};
}
function clippedIntervals(appointments,dayStart,dayEnd) {
  return appointments.filter(c=>OCCUPIED.has(c.status)).map(c=>{
    const start=wallTime(c.start_sql),end=wallTime(c.end_sql);
    return start==null||end==null||end<=start?null:[Math.max(dayStart,start),Math.min(dayEnd,end)];
  }).filter(v=>v&&v[1]>v[0]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
}
function freeIntervals(date,appointments,nowSql) {
  const start=dateOnly(date),now=wallTime(nowSql);
  if(start==null||now==null)return [];
  const end=start+DAY;
  // Suggestions only: unoccupied wall-clock intervals, not a therapist's
  // work-hours calendar. Booking remains validated by the server.
  const cursorStart=Math.max(start,(Math.floor(now/QUARTER)+1)*QUARTER);
  if(cursorStart>=end)return [];
  const occupied=clippedIntervals(appointments,start,end),result=[];
  let cursor=cursorStart;
  function add(from,to){
    const first=Math.ceil(from/QUARTER)*QUARTER;
    if(to-first<QUARTER)return; // avoid offering unusably tiny suggestions
    // Prefer a convenient 09:00 starting point when it lies in the interval.
    // This is a prefill convenience, never an assertion of working hours.
    const suggested=start+9*60*60000;
    const booking=suggested>=first&&suggested+QUARTER<=to?suggested:first;
    result.push({from:sqlString(first),to:sqlString(to),booking:localInput(booking),minutes:Math.floor((to-first)/60000)});
  }
  for(const [a,b] of occupied){
    if(b<=cursor)continue;
    if(a>cursor)add(cursor,a);
    cursor=Math.max(cursor,b);
    if(cursor>=end)break;
  }
  if(cursor<end)add(cursor,end);
  return result;
}
function buildAgenda(period,specialists,appointments,nowSql){
  return period.days.map(date=>{
    const start=dateOnly(date),end=start+DAY;
    const dayAppointments=appointments.filter(c=>{
      const a=wallTime(c.start_sql),b=wallTime(c.end_sql);
      return a!=null&&b!=null&&a<end&&b>start;
    });
    const groups=specialists.map(s=>{
      const all=dayAppointments.filter(c=>Number(c.specialist_id)===Number(s.specialist_id));
      return {...s,appointments:all.filter(c=>OCCUPIED.has(c.status)),released:all.filter(c=>!OCCUPIED.has(c.status)),
        free:s.status==="Працює"?freeIntervals(date,all,nowSql):[]};
    }).filter(g=>period.specialistId!=null||g.status==="Працює"||g.appointments.length||g.released.length);
    return {date,groups};
  });
}
module.exports={parseCalendar,dayString,dateOnly,wallTime,freeIntervals,buildAgenda};
