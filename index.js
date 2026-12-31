if (process.env.PSYCHOLOGIST_SKIP_DOTENV !== "1") require("dotenv").config();
const express = require("express");
const path = require("path");
const session = require("express-session");
const {requireAuth,validPasswordHash,wantsJson}=require("./utils/auth");
const {deploymentConfig,canonicalOrigin,securityHeaders,validateBody,csrfProtection,safeRequestError}=require("./utils/security");
const {logError,safeErrorCode,SERVER_ERROR_MESSAGE}=require("./utils/respond");

const deployment=deploymentConfig(process.env);
if(require.main===module){
  if(!validPasswordHash(process.env.ADMIN_PASSWORD_HASH)||!process.env.SESSION_SECRET||process.env.SESSION_SECRET==="change-me"){
    console.error("Запуск неможливий: задайте коректний ADMIN_PASSWORD_HASH (scrypt) і непорожній унікальний SESSION_SECRET у .env. Не використовуйте приклад change-me.");
    process.exit(1);
  }
  if(String(process.env.ADMIN_LOGIN||"admin").trim().length>128||!String(process.env.ADMIN_LOGIN||"admin").trim()){
    console.error("Запуск неможливий: ADMIN_LOGIN має містити від 1 до 128 символів.");
    process.exit(1);
  }
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy",deployment.trustProxy);
app.locals.workspaceUX = true;
function dateTimeParts(value) {
  if (value == null || value === "") return null;

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return {
      year: value.getFullYear(),
      month: value.getMonth() + 1,
      day: value.getDate(),
      hour: value.getHours(),
      minute: value.getMinutes(),
    };
  }

  if (typeof value !== "string" || !value.trim()) return null;

  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/.exec(value.trim());
  if (match) {
    const parts = {
      year: Number(match[1]),
      month: Number(match[2]),
      day: Number(match[3]),
      hour: Number(match[4] || 0),
      minute: Number(match[5] || 0),
    };
    const check = new Date(0);
    check.setFullYear(parts.year, parts.month - 1, parts.day);
    check.setHours(parts.hour, parts.minute, 0, 0);
    if (
      check.getFullYear() !== parts.year ||
      check.getMonth() + 1 !== parts.month ||
      check.getDate() !== parts.day ||
      parts.hour > 23 ||
      parts.minute > 59
    ) return null;
    return parts;
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
  };
}

function padDatePart(value) {
  return String(value).padStart(2, "0");
}

app.locals.fmtDate = (value) => {
  const parts = dateTimeParts(value);
  return parts ? `${padDatePart(parts.day)}.${padDatePart(parts.month)}.${String(parts.year).padStart(4, "0")}` : "—";
};
app.locals.fmtDateTime = (value) => {
  const parts = dateTimeParts(value);
  return parts
    ? `${app.locals.fmtDate(value)} ${padDatePart(parts.hour)}:${padDatePart(parts.minute)}`
    : "—";
};
app.locals.fmtTime = (value) => {
  const parts = dateTimeParts(value);
  return parts ? `${padDatePart(parts.hour)}:${padDatePart(parts.minute)}` : "—";
};
app.set("view engine","ejs");
app.use(securityHeaders(deployment));
if(deployment.production){
  app.use((req,res,next)=>{
    if(!req.secure||canonicalOrigin(req.protocol+"://"+req.get("Host"))!==deployment.origin){
      res.set("Cache-Control","no-store");
      return res.status(426).send("Використовуйте налаштоване захищене HTTPS-підключення через локальний довірений проксі.");
    }
    return next();
  });
}
app.use(express.static(path.join(__dirname,"public"),{dotfiles:"ignore"}));
app.use("/vendor/bootstrap",express.static(path.join(__dirname,"node_modules/bootstrap/dist")));
app.use("/vendor/bootstrap-icons",express.static(path.join(__dirname,"node_modules/bootstrap-icons/font")));
app.use("/vendor/inter",express.static(path.join(__dirname,"node_modules/@fontsource-variable/inter")));

// All dynamic responses (including auth, validation errors and PDF) are private.
app.use((req,res,next)=>{
  res.set("Cache-Control","no-store");
  res.locals.currentUser=null;res.locals.currentPath=req.path;
  return next();
});
app.use(express.urlencoded({extended:false,limit:"64kb",parameterLimit:512}));
app.use(express.json({limit:"64kb",strict:true}));
app.use(session({
  secret:process.env.SESSION_SECRET,
  resave:false,saveUninitialized:false,
  cookie:{path:"/",httpOnly:true,sameSite:"lax",maxAge:8*60*60*1000,secure:deployment.production},
}));
app.use((req,res,next)=>{res.locals.currentUser=req.session.user||null;return next();});
app.use(validateBody);
app.use(csrfProtection(deployment.origin));
app.use("/",require("./routes/auth"));
app.use(requireAuth);

// Automatic status maintenance, not a user-triggered cancellation action.
// Check bounded batches before authenticated dynamic reads/writes. A large
// backlog is never shown as an apparently valid open record while it drains.
const { reconcilePaymentDeadlines } = require("./services/paymentDeadlineService");
app.use(async (req,res,next)=>{
  try {
    const result = await reconcilePaymentDeadlines();
    if (result.more) {
      res.set("Retry-After","1");
      if (wantsJson(req)) return res.status(503).json({error:"Оновлюємо прострочені консультації. Повторіть запит."});
      return res.status(503).render("error",{title:"Оновлюємо консультації",message:"Оновлюємо прострочені консультації. Оновіть сторінку."});
    }
    return next();
  } catch (error) { return next(error); }
});

// Головна сторінка з оглядом консультацій і показників
app.use("/", require("./routes/dashboard"));

// Підключення файлів з маршрутами
app.use("/", require("./routes/clients"));
app.use("/", require("./routes/services"));
app.use("/", require("./routes/specialists"));
app.use("/", require("./routes/topics"));
app.use("/", require("./routes/consultations"));
app.get("/calendar", require("./controllers/calendarController").getCalendar);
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

app.use((err,req,res,next)=>{
  // Body-parser and URI errors may carry the full submitted body; never
  // serialize/log the raw error or pass it to Express's default handler.
  if(res.headersSent){logError("RESPONSE_STREAM",err);res.destroy();return;}
  if(err.status===413||err.type==="entity.too.large"||err.type==="parameters.too.many")
    return safeRequestError(req,res,413,"Запит завеликий. Скоротіть дані та повторіть.");
  if(err.status===415)return safeRequestError(req,res,415,"Непідтримуваний формат запиту.");
  if(err.status===400||err instanceof URIError)return safeRequestError(req,res,400,"Некоректний формат запиту.");
  logError("EXPRESS",err);
  return safeRequestError(req,res,500,SERVER_ERROR_MESSAGE);
});

if (require.main === module) {
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("PORT має бути цілим числом від 0 до 65535");
  }
  const query=require("./db/connection").runDBCommand;
  require("./database/migrations/002_reminder_dispatch").assertReady(query)
    .then(()=>require("./database/migrations/003_person_names").assertReady(query))
    .then(()=>reconcilePaymentDeadlines({drain:true})).then(() => app.listen(port, deployment.host, () => {
    console.log(`Сервер запущено на порту ${port}`);
    require("./jobs/paymentDeadlineJob").startPaymentDeadlineJob();
    // Для навчального проєкту достатньо стандартного сховища сесій у пам'яті процесу.
    if ((process.env.REMINDER_JOB || "on").trim().toLowerCase() !== "off") {
      require("./jobs/reminderJob").startReminderJob();
    }
  })).catch(async err => {
    console.error("Запуск зупинено: " + safeErrorCode(err) + ". Перевірте налаштування БД, міграції 002–003 та стан автоскасування за README.");
    await require("./db/connection").closePool().catch(()=>{});
    process.exitCode = 1;
  });
}

module.exports = app;
