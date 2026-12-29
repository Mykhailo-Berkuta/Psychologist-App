const express = require("express");
const router = express.Router();
router.param("id",require("../utils/validation").numericParam);
const reminderController = require("../controllers/reminderController");

router.get("/reminders", reminderController.getReminders);
router.post("/reminders/:id/retry", reminderController.retryReminder);

module.exports = router;
