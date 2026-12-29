const express = require("express");
const router = express.Router();
router.param("id",require("../utils/validation").numericParam);
const reportController = require("../controllers/reportController");

router.get("/reports", reportController.getReportsPage);
router.get("/reports/client/:id", reportController.getClientReport);
router.get("/reports/financial", reportController.getFinancialReport);

module.exports = router;
