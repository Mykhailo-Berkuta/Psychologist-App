const express = require("express");
const router = express.Router();
router.param("id",require("../utils/validation").numericParam);
const specialistController = require("../controllers/specialistController");

router.get("/specialists", specialistController.getSpecialists);
router.get("/add_specialist", specialistController.showAddForm);
router.post("/add_specialist", specialistController.addSpecialist);
router.get("/edit_specialist/:id", specialistController.showEditForm);
router.put("/specialists/:id", specialistController.updateSpecialist);
router.delete("/specialists/:id", specialistController.deleteSpecialist);

module.exports = router;
