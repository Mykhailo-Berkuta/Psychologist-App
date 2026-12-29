const express = require("express");
const router = express.Router();
router.param("id",require("../utils/validation").numericParam);
const consultationController = require("../controllers/consultationController");

router.get("/consultations", consultationController.getConsultations);
router.get("/consultations/:id", require("../controllers/consultationDetailController").getDetail);
router.post("/consultations/:id/confirm", consultationController.confirmConsultation);
router.post("/consultations/:id/no-show", consultationController.markNoShow);
router.post("/consultations/:id/complete", consultationController.completeConsultation);
router.post("/consultations/:id/cancel", consultationController.cancelConsultation);
router.get("/consultations/:id/reschedule", consultationController.showRescheduleForm);
router.post("/consultations/:id/reschedule", consultationController.rescheduleConsultation);
router.get("/add_consultation", consultationController.showAddForm);
router.post("/add_consultation", consultationController.addConsultation);

router.get("/edit_consultation/:id", consultationController.showEditForm);
router.put("/consultations/:id", consultationController.updateConsultation);
router.delete("/consultations/:id", consultationController.deleteConsultation);

module.exports = router;
