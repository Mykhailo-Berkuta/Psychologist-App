const { runDBCommand } = require("../db/connection");
const {paymentHistory}=require("../services/consultationReadService");
const { LEDGER_JOIN, NET, DUE, DEBT, REFUND, ANOMALY, BILLABLE, AMOUNTS, consultationTotals, snapshot } = require("../services/reportingService");
const { transaction, isBusinessError, fail, id } = require("../services/businessRules");
const { checkDeactivation } = require("../services/bookingService");
const { isFkRestrict } = require("../db/errors");
const { syncRemindersForClient } = require("../services/reminderService");
const { serverError } = require("../utils/respond");
const {
  validateRequiredText,
  validateOptionalText,
  validatePhone,
  validateEmail,
  validateEnum,
  validateDate,
} = require("../utils/validation");

// Перетворює дату з БД у формат РРРР-ММ-ДД для поля <input type="date">
function toInputDate(d) {
  if (!d) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

function validateClientInput(body) {
  body=body||{};
  const fields=[
    ["full_name",()=>validateRequiredText(body.full_name,"ПІБ",150)],
    ["phone",()=>validatePhone(body.phone)],
    ["email",()=>validateEmail(body.email)],
    ["birth_date",()=>validateDate(body.birth_date,"Дата народження",{minDate:"1900-01-01",maxToday:true})],
    ["registration_date",()=>validateDate(body.registration_date,"Дата реєстрації",{required:true,maxToday:true})],
    ["gender",()=>validateEnum(body.gender,["Жінка","Чоловік","Інше"],"Стать",true)],
    ["contact_method",()=>validateEnum(body.contact_method,["Телефон","Telegram","Email"],"Спосіб зв'язку")],
    ["status",()=>validateEnum(body.status,["Активний","На паузі","Завершив терапію"],"Статус")],
    ["contact_source",()=>validateOptionalText(body.contact_source,"Джерело",100)]
  ];
  for(const [field,validate] of fields){const error=validate();if(error)return {error,field};}
  return null;
}

// Список клієнтів
exports.getClients = async (req, res, next) => {
  try {
    const clients = await runDBCommand(`
      SELECT cl.*, TIMESTAMPDIFF(YEAR,cl.birth_date,CURDATE()) AS age,
        COALESCE(summary.consultations_count,0) AS consultations_count,
        COALESCE(summary.held_count,0) AS held_count,
        COALESCE(summary.total_cost,0.00) AS total_cost,
        COALESCE(summary.debt,0.00) AS debt,
        COALESCE(summary.due_total,0.00) AS due_total,
        COALESCE(summary.refund_total,0.00) AS refund_total,
        COALESCE(summary.anomaly_count,0) AS anomaly_count,
        DATEDIFF(DATE(summary.nearest),CURDATE()) AS days_to_next
      FROM Client cl LEFT JOIN (
        SELECT c.client_id,COUNT(*) AS consultations_count,SUM(c.status='Проведена') AS held_count,
          SUM(CASE WHEN ${BILLABLE} THEN c.agreed_price ELSE 0 END) AS total_cost,
          SUM(${DUE}) AS due_total,SUM(${DEBT}) AS debt,SUM(${REFUND}) AS refund_total,SUM(${ANOMALY}) AS anomaly_count,
          MIN(CASE WHEN c.status IN ('Запланована','Підтверджена') AND c.consultation_date>NOW() THEN c.consultation_date END) AS nearest
        FROM Consultation c ${LEDGER_JOIN} GROUP BY c.client_id
      ) summary ON summary.client_id=cl.client_id
    `);
    res.render("clients", { clients });
  } catch (err) {
    return next(err);
  }
};

// Форма додавання клієнта
exports.showAddForm = (req, res) => {
  const todayDate = toInputDate(new Date());
  res.render("add_client", { registrationDate: todayDate, todayDate, formData: {}, error: null,errorField:null });
};

// Додавання клієнта
exports.addClient = async (req, res, next) => {
  try {
    const validationError = validateClientInput(req.body);
    if (validationError) {
      if(req.get("X-Requested-With")==="fetch"||req.is("application/json"))return res.status(400).json(validationError);
      const todayDate = toInputDate(new Date());
      return res.status(400).render("add_client", {
        registrationDate: todayDate,
        todayDate,
        formData: req.body || {},
        error: validationError.error,errorField:validationError.field,
      });
    }

    const {
      full_name, birth_date, gender, phone, email, contact_source,
      contact_method, registration_date, status,
    } = req.body;
    await runDBCommand(
      `INSERT INTO Client
         (full_name, birth_date, gender, phone, email, contact_source, contact_method, registration_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        full_name.trim(), birth_date && birth_date.trim() ? birth_date.trim() : null,
        gender || null, phone.trim(),
        email && email.trim() ? email.trim() : null,
        contact_source && contact_source.trim() ? contact_source.trim() : null,
        contact_method, registration_date.trim(), status,
      ]
    );
    res.redirect("/clients");
  } catch (err) {
    return next(err);
  }
};

// Консультації конкретного клієнта
exports.getClientConsultations = async (req, res, next) => {
  try {
    const clientId=id(req.params.id,"Клієнт");
    const data = await snapshot(async query => {
      const clients = await query(
        `SELECT cl.*,
                TIMESTAMPDIFF(YEAR, cl.birth_date, CURDATE()) AS age
         FROM Client cl
         WHERE cl.client_id = ?`,
        [clientId]
      );
      if (!clients.length) return null;

      const consultations = await query(
        `SELECT c.consultation_id, c.consultation_date,
               DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE) AS end_time,
               (c.consultation_date <= NOW()) AS has_started,
               (DATE_ADD(c.consultation_date, INTERVAL c.agreed_duration_min MINUTE) <= NOW()) AS has_ended,
               c.agreed_duration_min,c.agreed_duration_is_estimated,
               (SELECT prev.consultation_id FROM Consultation prev WHERE prev.consultation_id=c.rescheduled_from_id AND prev.client_id=c.client_id) AS rescheduled_from_id,
               (SELECT child.consultation_id FROM Consultation child WHERE child.rescheduled_from_id=c.consultation_id AND child.client_id=c.client_id) AS rescheduled_to_id,
               (EXISTS(SELECT 1 FROM Payment p WHERE p.consultation_id=c.consultation_id OR p.origin_consultation_id=c.consultation_id)
                 OR EXISTS(SELECT 1 FROM Consultation child WHERE child.rescheduled_from_id=c.consultation_id)
                 OR EXISTS(SELECT 1 FROM Reminder r WHERE r.consultation_id=c.consultation_id AND (r.delivery_status<>'Очікує' OR r.dispatch_state IN ('claimed','unknown') OR r.attempt_count>0))
                 OR c.rescheduled_from_id IS NOT NULL) AS has_history,
               c.status, c.agreed_price,
                ${AMOUNTS},
                sp.full_name AS specialist_name, st.service_name, st.format,
                topic_list.topic_names
         FROM Consultation c
         JOIN Specialist sp ON c.specialist_id = sp.specialist_id
         LEFT JOIN ServiceType st ON c.service_id = st.service_id
         ${LEDGER_JOIN}
         LEFT JOIN (
           SELECT ct.consultation_id,
                  GROUP_CONCAT(t.topic_name ORDER BY t.topic_name SEPARATOR ', ') AS topic_names
           FROM ConsultationTopic ct
           JOIN Topic t ON t.topic_id = ct.topic_id
           GROUP BY ct.consultation_id
         ) topic_list ON topic_list.consultation_id = c.consultation_id
         WHERE c.client_id = ?
         ORDER BY
           CASE WHEN c.status IN ('Запланована','Підтверджена') THEN 0 ELSE 1 END ASC,
           CASE WHEN c.status IN ('Запланована','Підтверджена') THEN c.consultation_date END ASC,
           CASE WHEN c.status NOT IN ('Запланована','Підтверджена') THEN c.consultation_date END DESC`,
        [clientId]
      );

      return {client:clients[0],metrics:consultationTotals(consultations),consultations,payments:await paymentHistory(query,clientId)};
    });
    if(!data)return res.status(404).render("error",{title:"Клієнта не знайдено",message:"Клієнта з таким ідентифікатором не існує."});
    res.set("Cache-Control","no-store");
    res.render("client_consultations",data);
  } catch (err) {
    if(isBusinessError(err))return res.status(err.statusCode).render("error",{title:"Некоректний клієнт",message:err.message});
    return next(err);
  }
};

// Форма редагування клієнта
exports.showEditForm = async (req, res, next) => {
  try {
    const clients = await runDBCommand(
      "SELECT * FROM Client WHERE client_id = ?", [req.params.id]
    );
    if (clients.length === 0) {
      return res.status(404).send("Клієнта не знайдено");
    }
    const client = clients[0];
    res.render("edit_client", {
      client,
      birth: toInputDate(client.birth_date),
      registrationDate: toInputDate(client.registration_date),
      todayDate: toInputDate(new Date()),
    });
  } catch (err) {
    return next(err);
  }
};

// Оновлення клієнта (запит PUT)
exports.updateClient = async (req, res) => {
  try {
    const validationError = validateClientInput(req.body);
    if (validationError) {
      return res.status(400).json(validationError);
    }

    const {
      full_name, birth_date, gender, phone, email, contact_source,
      contact_method, registration_date, status,
    } = req.body;
    const updatedPhone = phone.trim();
    const updatedEmail = email && email.trim() ? email.trim() : null;
    await transaction(async (conn) => {
      const existingClients = await conn.query(
        `SELECT phone, email, contact_method, status
         FROM Client
         WHERE client_id = ? FOR UPDATE`,
        [id(req.params.id, "Клієнт")]
      );
      if (!existingClients.length) fail(404, "Клієнта не знайдено");
      if (status !== "Активний" && existingClients[0].status !== status) {
        await checkDeactivation(conn, "client_id", id(req.params.id, "Клієнт"));
      }
      await conn.query(
        `UPDATE Client
         SET full_name = ?, birth_date = ?, gender = ?, phone = ?, email = ?, contact_source = ?,
             contact_method = ?, registration_date = ?, status = ?
         WHERE client_id = ?`,
        [
          full_name.trim(), birth_date && birth_date.trim() ? birth_date.trim() : null,
          gender || null, updatedPhone, updatedEmail,
          contact_source && contact_source.trim() ? contact_source.trim() : null,
          contact_method, registration_date.trim(), status, req.params.id,
        ]
      );

      const oldClient = existingClients[0];
      if (oldClient && (
        oldClient.phone !== updatedPhone
        || oldClient.email !== updatedEmail
        || oldClient.contact_method !== contact_method
      )) {
        await syncRemindersForClient(conn, req.params.id);
      }
    });
    res.json({ redirect: req.body?.return_detail==="1"?"/clients/"+id(req.params.id,"Клієнт"):"/clients" });
  } catch (err) {
    if (isBusinessError(err)) return res.status(err.statusCode).json({error:err.message});
    serverError(res, err, "Оновлення клієнта", true);
  }
};

// Видалення клієнта (запит DELETE)
exports.deleteClient = async (req, res) => {
  try {
    await runDBCommand("DELETE FROM Client WHERE client_id = ?", [req.params.id]);
    res.json({ redirect: "/clients" });
  } catch (err) {
    if (isFkRestrict(err)) {
      try {
        const rows = await runDBCommand(
          "SELECT COUNT(*) AS consultation_count FROM Consultation WHERE client_id = ?",
          [req.params.id]
        );
        return res.status(409).json({
          error: `Неможливо видалити клієнта: у нього є консультації (${rows[0].consultation_count}). Щоб припинити роботу з клієнтом, змініть його статус на «Завершив терапію».`,
        });
      } catch (countError) {
        return serverError(res, countError, "Підрахунок консультацій клієнта", true);
      }
    }
    serverError(res, err, "Видалення клієнта", true);
  }
};
