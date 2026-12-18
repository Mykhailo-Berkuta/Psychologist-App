const { runDBCommand } = require("../db/connection");
const { serverError } = require("../utils/respond");

const invalidAmountMessage = "Сума має бути більшою за 0";
const invalidDateMessage = "Дата оплати не може бути пізніше за сьогодні";
const duplicateReceiptMessage = "Квитанція з таким номером уже існує";
const invalidDataMessage = "Дані порушують обмеження бази даних";

function todayAsInputDate() {
  const today = new Date();
  const month = String(today.getMonth() + 1).padStart(2, "0");
  const day = String(today.getDate()).padStart(2, "0");
  return `${today.getFullYear()}-${month}-${day}`;
}

function toInputDate(date) {
  if (!date) return "";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

function toCents(value) {
  return Math.round(Number(value) * 100);
}

function formatCents(value) {
  return (value / 100).toFixed(2);
}

async function getPaymentLimits(consultationId, excludedPaymentId) {
  const excludedPaymentClause = excludedPaymentId ? "AND p.payment_id <> ?" : "";
  const params = excludedPaymentId
    ? [excludedPaymentId, consultationId]
    : [consultationId];
  const rows = await runDBCommand(
    `SELECT c.agreed_price,
            COALESCE(SUM(
              CASE
                WHEN p.payment_type IN ('Передоплата', 'Оплата') THEN p.amount
                WHEN p.payment_type = 'Повернення' THEN -p.amount
                ELSE 0
              END
            ), 0) AS paid_amount
     FROM Consultation c
     LEFT JOIN Payment p
       ON p.consultation_id = c.consultation_id ${excludedPaymentClause}
     WHERE c.consultation_id = ?
     GROUP BY c.consultation_id, c.agreed_price`,
    params
  );
  return rows[0] || null;
}

async function validatePayment(payment, excludedPaymentId) {
  const amount = Number(payment.amount);
  if (!Number.isFinite(amount) || amount <= 0 || toCents(amount) <= 0) {
    return invalidAmountMessage;
  }
  if (!isValidDate(payment.payment_date) || payment.payment_date > todayAsInputDate()) {
    return invalidDateMessage;
  }

  const limits = await getPaymentLimits(payment.consultation_id, excludedPaymentId);
  if (!limits) return "Оберіть існуючу консультацію";

  const amountCents = toCents(amount);
  const paidCents = toCents(limits.paid_amount);
  if (payment.payment_type === "Передоплата" || payment.payment_type === "Оплата") {
    const remainingCents = toCents(limits.agreed_price) - paidCents;
    if (amountCents > remainingCents) {
      return `Сума перевищує залишок до сплати: ${formatCents(remainingCents)} грн`;
    }
  } else if (payment.payment_type === "Повернення" && amountCents > paidCents) {
    return `Повернення перевищує сплачену суму: ${formatCents(paidCents)} грн`;
  }
  return null;
}

async function getConsultationOptions() {
  return runDBCommand(`
    SELECT c.consultation_id, c.consultation_date, c.agreed_price, cl.full_name AS client_name
    FROM Consultation c
    JOIN Client cl ON cl.client_id = c.client_id
    ORDER BY c.consultation_date DESC
  `);
}

// Список оплат
exports.getPayments = async (req, res, next) => {
  try {
    const payments = await runDBCommand(`
      SELECT p.payment_id, p.receipt_number, cl.full_name AS client_name,
             c.consultation_date, DATE_FORMAT(p.payment_date, '%Y-%m-%d') AS payment_date, p.amount,
             p.payment_method, p.payment_type
      FROM Payment p
      JOIN Consultation c ON c.consultation_id = p.consultation_id
      JOIN Client cl ON cl.client_id = c.client_id
      ORDER BY p.payment_date DESC, p.payment_id DESC
    `);
    res.render("payments", { payments });
  } catch (err) {
    return next(err);
  }
};

// Форма додавання оплати
exports.showAddForm = async (req, res, next) => {
  try {
    const consultations = await getConsultationOptions();
    const today = todayAsInputDate();
    const rows = await runDBCommand(
      `SELECT COALESCE(MAX(CAST(SUBSTRING_INDEX(receipt_number, '-', -1) AS UNSIGNED)), 0) AS last_number
       FROM Payment
       WHERE receipt_number LIKE ?`,
      [`RCPT-${today.slice(0, 4)}-%`]
    );
    const receiptNumber = `RCPT-${today.slice(0, 4)}-${String(Number(rows[0].last_number) + 1).padStart(4, "0")}`;
    let selectedConsultationId = null;
    let amount = "";
    let paymentType = "Оплата";
    const requestedConsultationId = req.query.consultation_id;
    if (
      typeof requestedConsultationId === "string"
      && /^\d+$/.test(requestedConsultationId)
    ) {
      const consultationId = Number(requestedConsultationId);
      if (Number.isSafeInteger(consultationId) && consultationId > 0) {
        const selectedRows = await runDBCommand(
          `SELECT c.consultation_id, c.agreed_price,
                  DATE(c.consultation_date) > CURDATE() AS is_future,
                  COALESCE(SUM(
                    CASE
                      WHEN p.payment_type IN ('Передоплата', 'Оплата') THEN p.amount
                      WHEN p.payment_type = 'Повернення' THEN -p.amount
                      ELSE 0
                    END
                  ), 0) AS paid_amount
           FROM Consultation c
           LEFT JOIN Payment p ON p.consultation_id = c.consultation_id
           WHERE c.consultation_id = ?
           GROUP BY c.consultation_id, c.agreed_price, DATE(c.consultation_date)`,
          [consultationId]
        );
        if (selectedRows.length > 0) {
          const consultation = selectedRows[0];
          selectedConsultationId = Number(consultation.consultation_id);
          paymentType = Number(consultation.is_future) ? "Передоплата" : "Оплата";
          const remainingCents =
            toCents(consultation.agreed_price) - toCents(consultation.paid_amount);
          if (remainingCents > 0) {
            amount = formatCents(remainingCents);
          }
        }
      }
    }
    res.render("add_payment", {
      consultations,
      paymentDate: today,
      receiptNumber,
      selectedConsultationId,
      amount,
      paymentType,
    });
  } catch (err) {
    return next(err);
  }
};

// Додавання оплати
exports.addPayment = async (req, res, next) => {
  try {
    const {
      consultation_id, payment_date, amount, payment_method, payment_type, receipt_number,
    } = req.body;
    const validationError = await validatePayment(req.body);
    if (validationError) {
      return res.status(400).send(validationError);
    }

    await runDBCommand(
      `INSERT INTO Payment
         (consultation_id, payment_date, amount, payment_method, payment_type, receipt_number)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [consultation_id, payment_date, amount, payment_method, payment_type, receipt_number]
    );
    res.redirect("/payments");
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).send(duplicateReceiptMessage);
    }
    if (err.code === "ER_CHECK_CONSTRAINT_VIOLATED") {
      return res.status(400).send(invalidDataMessage);
    }
    return next(err);
  }
};

// Форма редагування оплати
exports.showEditForm = async (req, res, next) => {
  try {
    const rows = await runDBCommand(
      "SELECT * FROM Payment WHERE payment_id = ?", [req.params.id]
    );
    if (rows.length === 0) {
      return res.status(404).send("Оплату не знайдено");
    }
    const consultations = await getConsultationOptions();
    res.render("edit_payment", {
      payment: rows[0],
      paymentDate: toInputDate(rows[0].payment_date),
      consultations,
    });
  } catch (err) {
    return next(err);
  }
};

// Оновлення оплати
exports.updatePayment = async (req, res) => {
  try {
    const {
      consultation_id, payment_date, amount, payment_method, payment_type, receipt_number,
    } = req.body;
    const validationError = await validatePayment(req.body, req.params.id);
    if (validationError) {
      return res.status(400).json({ error: validationError });
    }

    await runDBCommand(
      `UPDATE Payment
       SET consultation_id = ?, payment_date = ?, amount = ?, payment_method = ?,
           payment_type = ?, receipt_number = ?
       WHERE payment_id = ?`,
      [consultation_id, payment_date, amount, payment_method, payment_type, receipt_number, req.params.id]
    );
    res.json({ redirect: "/payments" });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ error: duplicateReceiptMessage });
    }
    if (err.code === "ER_CHECK_CONSTRAINT_VIOLATED") {
      return res.status(400).json({ error: invalidDataMessage });
    }
    serverError(res, err, "Оновлення оплати", true);
  }
};

// Видалення оплати
exports.deletePayment = async (req, res) => {
  try {
    await runDBCommand("DELETE FROM Payment WHERE payment_id = ?", [req.params.id]);
    res.json({ redirect: "/payments" });
  } catch (err) {
    serverError(res, err, "Видалення оплати", true);
  }
};
