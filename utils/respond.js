"use strict";
const SERVER_ERROR_MESSAGE="Внутрішня помилка сервера. Спробуйте пізніше.";
// Driver errors may embed full SQL, parameter values and sensitive notes.
// Only allowlisted operational codes and static call-site labels reach logs.
const LOG_CODES=new Set(["ER_DUP_ENTRY","ER_ROW_IS_REFERENCED_2","ER_NO_REFERENCED_ROW_2","ER_CHECK_CONSTRAINT_VIOLATED",
  "ER_BAD_NULL_ERROR","ER_DATA_TOO_LONG","ER_TRUNCATED_WRONG_VALUE","ER_LOCK_DEADLOCK","ER_LOCK_WAIT_TIMEOUT",
  "ER_BAD_FIELD_ERROR","ER_NO_SUCH_TABLE","ER_ACCESS_DENIED_ERROR","ER_DBACCESS_DENIED_ERROR","ER_BAD_DB_ERROR",
  "ER_PARSE_ERROR","ER_CON_COUNT_ERROR","ER_WRONG_ARGUMENTS","ECONNREFUSED","ECONNRESET","ETIMEDOUT","EPIPE",
  "PROTOCOL_CONNECTION_LOST","ER_NET_PACKET_TOO_LARGE","EADDRINUSE"]);
function safeErrorCode(error){return LOG_CODES.has(error?.code)?error.code:"ERROR";}
function logError(context,error){console.error("[APP_ERROR]",String(context),safeErrorCode(error));}
function serverError(res,err,context,asJson){
  logError(context,err);
  if(res.headersSent){res.destroy();return;}
  return asJson?res.status(500).json({error:SERVER_ERROR_MESSAGE}):res.status(500).send(SERVER_ERROR_MESSAGE);
}
module.exports={serverError,logError,safeErrorCode,SERVER_ERROR_MESSAGE};
