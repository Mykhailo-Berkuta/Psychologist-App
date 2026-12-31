"use strict";
const cron = require("node-cron");
const { reconcilePaymentDeadlines } = require("../services/paymentDeadlineService");
const { logError } = require("../utils/respond");

async function checkPaymentDeadlines() {
  try { return await reconcilePaymentDeadlines({drain:true}); }
  catch (error) { logError("PAYMENT_DEADLINE_JOB", error); return null; }
}

// Startup catch-up runs before app.listen. Periodic catch-up uses the same
// idempotent service as the authenticated requests and mutating actions.
function startPaymentDeadlineJob() {
  return cron.schedule("* * * * *", checkPaymentDeadlines);
}
module.exports = { startPaymentDeadlineJob, checkPaymentDeadlines };
