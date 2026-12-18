const express = require("express");
const path = require("path");

const app = express();
app.set("view engine", "ejs");
app.use(express.urlencoded({ extended: true })); // дані з HTML-форм
app.use(express.json());                         // дані у форматі JSON (для PUT і DELETE)
app.use(express.static("public"));
app.use(
  "/vendor/bootstrap",
  express.static(path.join(__dirname, "node_modules/bootstrap/dist"))
);

// Головна сторінка з оглядом консультацій і показників
app.use("/", require("./routes/dashboard"));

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

app.use((req, res) => {
  res.status(404).render("error", {
    title: "Сторінку не знайдено",
    message: "Такої сторінки немає або її адресу змінено.",
  });
});

app.use((err, req, res, next) => {
  console.error("Помилка Express:", err);
  if (res.headersSent) return next(err);

  const acceptsJson = String(req.get("Accept") || "").includes("application/json");
  if (req.xhr || acceptsJson || req.method !== "GET") {
    return res.status(500).json({
      error: "Внутрішня помилка сервера. Спробуйте пізніше.",
    });
  }

  res.status(500).render("error", {
    title: "Внутрішня помилка сервера",
    message: "Внутрішня помилка сервера. Спробуйте пізніше.",
  });
});

if (require.main === module) {
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("PORT має бути цілим числом від 0 до 65535");
  }
  app.listen(port, () => {
    console.log(`Сервер запущено на порту ${port}`);
    if ((process.env.REMINDER_JOB || "on").trim().toLowerCase() !== "off") {
      require("./jobs/reminderJob").startReminderJob();
    }
  });
}

module.exports = app;