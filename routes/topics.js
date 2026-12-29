const express = require("express");
const router = express.Router();
router.param("id",require("../utils/validation").numericParam);
const topicController = require("../controllers/topicController");

router.get("/topics", topicController.getTopics);
router.get("/add_topic", topicController.showAddForm);
router.post("/add_topic", topicController.addTopic);
router.get("/edit_topic/:id", topicController.showEditForm);
router.put("/topics/:id/archive", topicController.setArchive);
router.put("/topics/:id", topicController.updateTopic);
router.delete("/topics/:id", topicController.deleteTopic);

module.exports = router;
