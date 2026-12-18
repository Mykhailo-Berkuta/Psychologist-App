const express = require("express");
const router = express.Router();
const statController = require("../controllers/statController");

router.get("/stats/specialists", statController.getSpecialistsStat);
router.get("/stats/clients", statController.getClientsStat);
router.get("/stats/services", statController.getServicesStat);
router.get("/stats/topics", statController.getTopicsStat);

module.exports = router;