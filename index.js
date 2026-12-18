require("dotenv").config();
const express = require("express");
const path = require("path");
const session = require("express-session");
const { requireAuth } = require("./utils/auth");

if (require.main === module) {
  const missingSettings = [];
  if (!process.env.ADMIN_PASSWORD_HASH) missingSettings.push("ADMIN_PASSWORD_HASH");
  if (!process.env.SESSION_SECRET) missingSettings.push("SESSION_SECRET");
  if (missingSettings.length > 0) {
    console.error(
      `Запуск неможливий: задайте в .env обов'язкові параметри ${missingSettings.join(" і ")}.`
    );
    process.exit(1);
  }
}

const app = express();
app.set("view engine", "ejs");
app.use(express.urlencoded({ extended: true })); // дані з HTML-форм
app.use(express.json());                         // дані у форматі JSON (для PUT і DELETE)
app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    maxAge: 8 * 60 * 60 * 1000,
    secure: process.env.NODE_ENV === "production",
  },
}));
app.use(express.static("public"));
app.use(
  "/vendor/bootstrap",
  express.static(path.join(__dirname, "node_modules/bootstrap/dist"))
);
app.use(
  "/vendor/bootstrap-icons",
  express.static(path.join(__dirname, "node_modules/bootstrap-icons/font"))
);
app.use(
  "/vendor/inter",
  express.static(path.join(__dirname, "node_modules/@fontsource-variable/inter"))
);

app.use("/", require("./routes/auth"));
app.use(requireAuth);
app.use((req, res, next) => {
  res.locals.currentUser = req.session.user;
  res.locals.currentPath = req.path;
  next();
});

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
    // Для навчального проєкту достатньо стандартного сховища сесій у пам'яті процесу.
    if ((process.env.REMINDER_JOB || "on").trim().toLowerCase() !== "off") {
      require("./jobs/reminderJob").startReminderJob();
    }
  });
}

module.exports = app;