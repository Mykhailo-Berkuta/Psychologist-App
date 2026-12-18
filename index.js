const express = require("express");

const app = express();
app.set("view engine", "ejs");
app.use(express.urlencoded({ extended: true })); // дані з HTML-форм
app.use(express.json());                         // дані у форматі JSON (для PUT і DELETE)
app.use(express.static("public"));

// Головна сторінка веде на список клієнтів
app.get("/", (req, res) => res.redirect("/clients"));

// Підключення файлів з маршрутами
app.use("/", require("./routes/clients"));
app.use("/", require("./routes/services"));
app.use("/", require("./routes/specialists"));
app.use("/", require("./routes/topics"));
app.use("/", require("./routes/consultations"));
app.use("/", require("./routes/payments"));
app.use("/", require("./routes/reminders"));
app.use("/", require("./routes/stats"));
app.use("/", require("./routes/reports"));

app.listen(3000, () => {
  console.log("Сервер запущено на порту 3000");
  if ((process.env.REMINDER_JOB || "on").trim().toLowerCase() !== "off") {
    require("./jobs/reminderJob").startReminderJob();
  }
});