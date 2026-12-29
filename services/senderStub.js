"use strict";
const {validateEmail,validatePhone}=require("../utils/validation");

// Pure pre-send validation. The sender is a local simulation, not a network
// delivery. Never pass/log recipients, appointment details or message text.
function validate(reminder){
  if(reminder.channel==="Email")return validateEmail(reminder.email,true)?"Для Email потрібна коректна адреса електронної пошти клієнта":null;
  if(["SMS","Telegram"].includes(reminder.channel))return validatePhone(reminder.phone)?"Для цього каналу потрібен коректний телефон клієнта":null;
  return "Невідомий канал нагадування";
}
async function send({reminder_id,channel}){
  console.log("[REMINDER SIMULATION]",Number(reminder_id),channel);
  return {simulated:true};
}
module.exports={validate,send};
