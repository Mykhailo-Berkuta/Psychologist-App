const express = require("express");
const router = express.Router();
router.param("id",require("../utils/validation").numericParam);
const paymentController = require("../controllers/paymentController");

router.get("/payments", paymentController.getPayments);
router.get("/add_payment", paymentController.showAddForm);
router.post("/add_payment", paymentController.addPayment);
router.get("/edit_payment/:id", paymentController.showEditForm);
router.put("/payments/:id", paymentController.updatePayment);
router.delete("/payments/:id", paymentController.deletePayment);

module.exports = router;
