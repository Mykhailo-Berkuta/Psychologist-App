const { runDBCommand } = require("../db/connection");
const {
  addReportHeader,
  addReportText,
  addSectionHeading,
  createReportDocument,
  drawTable,
  formatPdfDate,
  formatPdfDateTime,
  formatPdfMoney,
  sendPdf,
} = require("../utils/pdf");

const CLIENT_DETAILS_COLUMNS = [
  { header: "Поле", width: 150 },
  { header: "Значення", width: 365 },
];

const CLIENT_CONSULTATION_COLUMNS = [
  { header: "Дата й час", width: 78 },
  { header: "Психолог", width: 94 },
  { header: "Послуга", width: 93 },
  { header: "Статус", width: 68 },
  { header: "Узгоджено, грн", width: 58, align: "right" },
  { header: "Сплачено, грн", width: 58, align: "right" },
  { header: "Залишок, грн", width: 66, align: "right" },
];

const FINANCIAL_COLUMNS = [
  { header: "Дата", width: 52 },
  { header: "№ квитанції", width: 75 },
  { header: "Клієнт", width: 102 },
  { header: "Дата консультації", width: 68 },
  { header: "Спосіб", width: 58 },
  { header: "Тип", width: 70 },
  { header: "Сума, грн", width: 90, align: "right" },
];

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function formatReportDateTime(value) {
  if (!value) return "—";
  const match = String(value).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
  return match ? `${formatPdfDate(match[1])} ${match[2]}` : formatPdfDateTime(value);
}

function buildClientDocument(client, consultations) {
  const doc = createReportDocument();
  addReportHeader(doc, "Картка клієнта");
  addSectionHeading(doc, "Дані клієнта");
  drawTable(doc, CLIENT_DETAILS_COLUMNS, [
    ["ПІБ", client.full_name || "—"],
    ["Вік", client.age == null ? "—" : String(client.age)],
    ["Дата народження", formatPdfDate(client.birth_date)],
    ["Стать", client.gender || "—"],
    ["Телефон", client.phone || "—"],
    ["Email", client.email || "—"],
    ["Спосіб зв'язку", client.contact_method || "—"],
    ["Джерело", client.contact_source || "—"],
    ["Дата реєстрації", formatPdfDate(client.registration_date)],
    ["Статус", client.status || "—"],
  ]);

  addSectionHeading(doc, "Консультації клієнта");
  if (consultations.length === 0) {
    addReportText(doc, "Консультацій немає");
  } else {
    drawTable(
      doc,
      CLIENT_CONSULTATION_COLUMNS,
      consultations.map((consultation) => [
        formatReportDateTime(consultation.consultation_date),
        consultation.specialist_name || "—",
        consultation.service_name || "Уточнюється",
        consultation.status || "—",
        formatPdfMoney(consultation.agreed_price),
        formatPdfMoney(consultation.paid_amount),
        formatPdfMoney(consultation.balance),
      ]),
      { fontSize: 7.5 }
    );
  }

  const totalAgreed = consultations.reduce((sum, consultation) => {
    if (["Скасована", "Перенесена"].includes(consultation.status)) return sum;
    return sum + Number(consultation.agreed_price || 0);
  }, 0);
  const totalPaid = consultations.reduce(
    (sum, consultation) => sum + Number(consultation.paid_amount || 0),
    0
  );
  const due = consultations.reduce((sum, consultation) => {
    if (["Скасована", "Перенесена"].includes(consultation.status)) return sum;
    return sum + Math.max(0, Number(consultation.balance || 0));
  }, 0);

  addSectionHeading(doc, "Підсумок");
  drawTable(doc, CLIENT_DETAILS_COLUMNS, [
    ["Кількість консультацій", String(consultations.length)],
    ["Загальна узгоджена вартість", `${formatPdfMoney(totalAgreed)} грн`],
    ["Сплачено всього", `${formatPdfMoney(totalPaid)} грн`],
    ["Залишок до сплати", `${formatPdfMoney(due)} грн`],
  ]);
  return doc;
}

function buildFinancialDocument(from, to, payments) {
  const doc = createReportDocument();
  addReportHeader(doc, "Фінансовий звіт за період");
  addReportText(doc, `Період: ${formatPdfDate(from)} — ${formatPdfDate(to)}`);

  if (payments.length === 0) {
    addReportText(doc, "За обраний період оплат немає");
  } else {
    drawTable(
      doc,
      FINANCIAL_COLUMNS,
      payments.map((payment) => [
        formatPdfDate(payment.payment_date),
        payment.receipt_number || "—",
        payment.client_name || "—",
        formatPdfDate(payment.consultation_date),
        payment.payment_method || "—",
        payment.payment_type || "—",
        formatPdfMoney(
          payment.payment_type === "Повернення"
            ? -Number(payment.amount)
            : Number(payment.amount)
        ),
      ]),
      { fontSize: 7.5 }
    );
  }

  const methods = ["Готівка", "Картка", "Переказ"];
  const totals = methods.map((method) => {
    const methodPayments = payments.filter(
      (payment) => payment.payment_method === method
    );
    const income = methodPayments.reduce((sum, payment) => (
      payment.payment_type === "Повернення"
        ? sum
        : sum + Number(payment.amount)
    ), 0);
    const refunds = methodPayments.reduce((sum, payment) => (
      payment.payment_type === "Повернення"
        ? sum + Number(payment.amount)
        : sum
    ), 0);
    return { method, income, refunds, net: income - refunds };
  });

  addSectionHeading(doc, "Підсумки за способами оплати");
  drawTable(
    doc,
    [
      { header: "Спосіб / підсумок", width: 180 },
      { header: "Надходження", width: 112, align: "right" },
      { header: "Повернення", width: 112, align: "right" },
      { header: "Чистий дохід", width: 111, align: "right" },
    ],
    [
      ...totals.map((total) => [
        total.method,
        formatPdfMoney(total.income),
        formatPdfMoney(total.refunds),
        formatPdfMoney(total.net),
      ]),
      [
        "Разом",
        formatPdfMoney(totals.reduce((sum, total) => sum + total.income, 0)),
        formatPdfMoney(totals.reduce((sum, total) => sum + total.refunds, 0)),
        formatPdfMoney(totals.reduce((sum, total) => sum + total.net, 0)),
      ],
    ],
    { fontSize: 7.5 }
  );
  return doc;
}

exports.getReportsPage = (req, res) => {
  res.render("reports", {
    from: "2026-01-01",
    to: "2026-12-31",
  });
};

exports.getClientReport = async (req, res) => {
  const clientId = Number(req.params.id);
  if (!Number.isInteger(clientId) || clientId < 1) {
    return res.status(404).send("Клієнта не знайдено");
  }

  try {
    const clients = await runDBCommand(
      `SELECT client_id, full_name,
              TIMESTAMPDIFF(YEAR, birth_date, CURDATE()) AS age,
              DATE_FORMAT(birth_date, '%Y-%m-%d') AS birth_date,
              gender, phone, email, contact_method, contact_source,
              DATE_FORMAT(registration_date, '%Y-%m-%d') AS registration_date,
              status
       FROM Client
       WHERE client_id = ?`,
      [clientId]
    );
    if (clients.length === 0) {
      return res.status(404).send("Клієнта не знайдено");
    }

    const consultations = await runDBCommand(
      `SELECT c.consultation_id,
              DATE_FORMAT(c.consultation_date, '%Y-%m-%d') AS consultation_date,
              c.status, c.agreed_price,
              COALESCE(pt.paid_amount, 0.00) AS paid_amount,
              c.agreed_price - COALESCE(pt.paid_amount, 0.00) AS balance,
              sp.full_name AS specialist_name, st.service_name
       FROM Consultation c
       JOIN Specialist sp ON sp.specialist_id = c.specialist_id
       LEFT JOIN ServiceType st ON st.service_id = c.service_id
       LEFT JOIN (
         SELECT consultation_id,
                SUM(CASE
                  WHEN payment_type IN ('Передоплата', 'Оплата') THEN amount
                  WHEN payment_type = 'Повернення' THEN -amount
                  ELSE 0
                END) AS paid_amount
         FROM Payment
         GROUP BY consultation_id
       ) pt ON pt.consultation_id = c.consultation_id
       WHERE c.client_id = ?
       ORDER BY c.consultation_date ASC, c.consultation_id ASC`,
      [clientId]
    );

    const doc = buildClientDocument(clients[0], consultations);
    sendPdf(res, doc, `client-card-${clientId}.pdf`);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      res.status(500).send("Не вдалося сформувати PDF-звіт");
    }
  }
};

exports.getFinancialReport = async (req, res) => {
  const from = req.query.from;
  const to = req.query.to;
  if (!validDate(from) || !validDate(to)) {
    return res.status(400).send("Вкажіть коректні дати початку та завершення періоду");
  }
  if (from > to) {
    return res.status(400).send("Дата початку періоду не може бути пізніше дати завершення");
  }

  try {
    const payments = await runDBCommand(
      `SELECT DATE_FORMAT(p.payment_date, '%Y-%m-%d') AS payment_date,
              p.receipt_number, cl.full_name AS client_name,
              DATE_FORMAT(c.consultation_date, '%Y-%m-%d %H:%i') AS consultation_date,
              p.payment_method, p.payment_type, p.amount
       FROM Payment p
       JOIN Consultation c ON c.consultation_id = p.consultation_id
       JOIN Client cl ON cl.client_id = c.client_id
       WHERE p.payment_date BETWEEN ? AND ?
       ORDER BY p.payment_date ASC, p.payment_id ASC`,
      [from, to]
    );
    const doc = buildFinancialDocument(from, to, payments);
    sendPdf(
      res,
      doc,
      `financial-report-${from}_${to}.pdf`
    );
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      res.status(500).send("Не вдалося сформувати PDF-звіт");
    }
  }
};

