"use strict";

// Pure pre-send validation. The sender is a local simulation, not a network
// delivery. Never pass/log recipients, appointment details or message text.
function validate(reminder){
  if(reminder.channel==="Email")return reminder.email?.trim()?null:"Для Email потрібна адреса електронної пошти клієнта";
  if(["SMS","Telegram"].includes(reminder.channel))return reminder.phone?.trim()?null:"Для цього каналу потрібен телефон клієнта";
  return "Невідомий канал нагадування";
}
async function send({reminder_id,channel}){
  console.log("[REMINDER SIMULATION]",Number(reminder_id),channel);
  return {simulated:true};
}
module.exports={validate,send};
