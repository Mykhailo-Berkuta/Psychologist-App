const { runDBCommand } = require("../db/connection");
const {paymentHistory}=require("../services/consultationReadService");
const { LEDGER_JOIN, NET, DUE, DEBT, REFUND, ANOMALY, BILLABLE, AMOUNTS, consultationTotals, snapshot } = require("../services/reportingService");
const { transaction, isBusinessError, fail, id } = require("../services/businessRules");
const { checkDeactivation } = require("../services/bookingService");
const { isFkRestrict } = require("../db/errors");
const { syncRemindersForClient } = require("../services/reminderService");
const { serverError } = require("../utils/respond");
const {wantsJson}=require("../utils/auth");
const {validatePersonName,personNameValues}=require("../utils/personName");
const {
  validateOptionalText,
  validatePhone,
  normalizePhone,
  validateEmail,
  normalizeEmail,
  validateEnum,
  validateDate,
  firstFieldError,optionalText,
} = require("../utils/validation");

// Перетворює дату з БД у формат РРРР-ММ-ДД для поля <input type="date">
function toInputDate(d) {
  if (!d) return "";
  if(typeof d==="string")return d.slice(0,10);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

async function todayDate(){
  const [clock]=await runDBCommand("SELECT DATE_FORMAT(CURDATE(),'%Y-%m-%d') AS today");
  return clock.today;
}
function validateClientInput(body,today) {
  body=body||{};
  return validatePersonName(body)||firstFieldError([
    ["phone",()=>validatePhone(body.phone)],
    ["email",()=>validateEmail(body.email,body.contact_method==="Email")],
    ["birth_date",()=>validateDate(body.birth_date,"Дата народження",{minDate:"1900-01-01",maxDate:today})],
    ["registration_date",()=>validateDate(body.registration_date,"Дата реєстрації",{required:true,maxDate:today})],
    ["registration_date",()=>body.birth_date?.trim()&&body.birth_date.trim()>body.registration_date.trim()?"Дата реєстрації не може бути раніше дати народження":null],
    ["gender",()=>validateEnum(body.gender,["Жінка","Чоловік","Інше"],"Стать",true)],
    ["contact_method",()=>validateEnum(body.contact_method,["Телефон","Telegram","Email"],"Спосіб зв'язку")],
    ["status",()=>validateEnum(body.status,["Активний","На паузі","Завершив терапію"],"Статус")],
    ["contact_source",()=>validateOptionalText(body.contact_source,"Джерело",100)]
  ]);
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
      ORDER BY cl.full_name,cl.client_id
    `);
    res.render("clients", { clients });
  } catch (err) {
    return next(err);
  }
};

// Форма додавання клієнта
exports.showAddForm=async(req,res,next)=>{
  try{const today=await todayDate();return res.render("add_client",{registrationDate:today,todayDate:today,formData:{},error:null,errorField:null});}catch(err){next(err);}
};

// Додавання клієнта
exports.addClient = async (req, res, next) => {
  try {
    const today=await todayDate();
    const validationError=validateClientInput(req.body,today);
    if (validationError) {
      if(wantsJson(req))return res.status(400).json(validationError);
      return res.status(400).render("add_client", {
        registrationDate:today,
        todayDate:today,
        formData: req.body || {},
        error: validationError.error,errorField:validationError.field,
      });
    }

    const {
      birth_date, gender, phone, email, contact_source,
      contact_method, registration_date, status,
    } = req.body;
    await runDBCommand(
      `INSERT INTO Client
         (last_name, first_name, patronymic, birth_date, gender, phone, email, contact_source, contact_method, registration_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        ...personNameValues(req.body), birth_date && birth_date.trim() ? birth_date.trim() : null,
        gender || null, normalizePhone(phone),normalizeEmail(email),optionalText(contact_source),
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

      const client=clients[0];
      // Non-blocking, exact contact similarity warning only; family members
      // can share contact details. No other client's information is exposed.
      const phone=validatePhone(client.phone)?null:normalizePhone(client.phone);
      const email=validateEmail(client.email)?null:normalizeEmail(client.email);
      const [duplicates]=await query(`SELECT COUNT(*) AS n FROM Client WHERE client_id<>? AND
        ((? IS NOT NULL AND REPLACE(REPLACE(REPLACE(REPLACE(TRIM(phone),' ',''),'(',''),')',''),'-','')=?)
         OR (? IS NOT NULL AND LOWER(TRIM(email))=LOWER(?)))`,[clientId,phone,phone,email,email]);
      return {client,metrics:consultationTotals(consultations),consultations,payments:await paymentHistory(query,clientId),
        possibleDuplicateCount:Number(duplicates.n),phoneLink:phone,emailLink:email,
        contactWarning:Boolean(validatePhone(client.phone)||validateEmail(client.email,client.contact_method==="Email"))};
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
      "SELECT * FROM Client WHERE client_id = ?", [id(req.params.id,"Клієнт")]
    );
    if (clients.length === 0) {
      return res.status(404).send("Клієнта не знайдено");
    }
    const client = clients[0];
    res.render("edit_client", {
      client,
      birth: toInputDate(client.birth_date),
      registrationDate: toInputDate(client.registration_date),
      todayDate: await todayDate(),
    });
  } catch (err) {
    return next(err);
  }
};

// Оновлення клієнта (запит PUT)
exports.updateClient = async (req, res) => {
  try {
    const today=await todayDate();
    const validationError=validateClientInput(req.body,today);
    if (validationError) {
      return res.status(400).json(validationError);
    }

    const {
      birth_date, gender, phone, email, contact_source,
      contact_method, registration_date, status,
    } = req.body;
    const clientId=id(req.params.id,"Клієнт");
    const updatedPhone=normalizePhone(phone);
    const updatedEmail=normalizeEmail(email);
    await transaction(async (conn) => {
      const existingClients = await conn.query(
        `SELECT phone, email, contact_method, status
         FROM Client
         WHERE client_id = ? FOR UPDATE`,
        [clientId]
      );
      if (!existingClients.length) fail(404, "Клієнта не знайдено");
      if (status !== "Активний" && existingClients[0].status !== status) {
        await checkDeactivation(conn, "client_id", clientId);
      }
      await conn.query(
        `UPDATE Client
         SET last_name = ?, first_name = ?, patronymic = ?, birth_date = ?, gender = ?, phone = ?, email = ?, contact_source = ?,
             contact_method = ?, registration_date = ?, status = ?
         WHERE client_id = ?`,
        [
          ...personNameValues(req.body), birth_date && birth_date.trim() ? birth_date.trim() : null,
          gender || null, updatedPhone, updatedEmail,
          optionalText(contact_source),
          contact_method, registration_date.trim(), status, clientId,
        ]
      );

      const oldClient = existingClients[0];
      if (oldClient && (
        (validatePhone(oldClient.phone)?oldClient.phone:normalizePhone(oldClient.phone))!==updatedPhone
        || (validateEmail(oldClient.email)?oldClient.email:normalizeEmail(oldClient.email))!==updatedEmail
        || oldClient.contact_method !== contact_method
      )) {
        await syncRemindersForClient(conn, clientId);
      }
    });
    res.json({ redirect: req.body?.return_detail==="1"?"/clients/"+clientId:"/clients" });
  } catch (err) {
    if (isBusinessError(err)) return res.status(err.statusCode).json({error:err.message,field:err.field});
    serverError(res, err, "Оновлення клієнта", true);
  }
};

// Видалення клієнта (запит DELETE)
exports.deleteClient = async (req, res) => {
  try {
    const result=await runDBCommand("DELETE FROM Client WHERE client_id=?",[id(req.params.id,"Клієнт")]);
    if(!result.affectedRows)fail(404,"Клієнта не знайдено");
    res.json({ redirect: "/clients" });
  } catch (err) {
    if (isFkRestrict(err)) {
      try {
        const rows = await runDBCommand(
          "SELECT COUNT(*) AS consultation_count FROM Consultation WHERE client_id = ?",
          [id(req.params.id,"Клієнт")]
        );
        return res.status(409).json({
          error: `Неможливо видалити клієнта: у нього є консультації (${rows[0].consultation_count}). Щоб припинити роботу з клієнтом, змініть його статус на «Завершив терапію».`,
        });
      } catch (countError) {
        return serverError(res, countError, "Підрахунок консультацій клієнта", true);
      }
    }
    if(isBusinessError(err))return res.status(err.statusCode).json({error:err.message,field:err.field});
    serverError(res, err, "CLIENT_DELETE", true);
  }
};
