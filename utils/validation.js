function validateRequiredText(value, label, maxLength) {
  if (value == null || value === "") {
    return `${label} не може бути порожнім`;
  }
  if (typeof value !== "string") {
    return `${label} має бути текстом`;
  }
  const text = value.trim();
  if (!text) {
    return `${label} не може бути порожнім`;
  }
  if (text.length > maxLength) {
    return `${label} не може містити більше ніж ${maxLength} символів`;
  }
  return null;
}

function validateOptionalText(value, label, maxLength) {
  if (value == null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    return `${label} має бути текстом`;
  }
  const text = value.trim();
  return text.length > maxLength
    ? `${label} не може містити більше ніж ${maxLength} символів`
    : null;
}

function validatePhone(value) {
  if (typeof value !== "string") {
    return "Телефон має бути текстом";
  }
  const phone = value.trim();
  const digits = phone.replace(/\D/g, "");
  if (phone.length > 20) {
    return "Телефон не може містити більше ніж 20 символів";
  }
  if (!/^\+?[0-9() -]+$/.test(phone) || digits.length < 10 || digits.length > 13) {
    return "Телефон має містити від 10 до 13 цифр і лише цифри, пробіли, дужки, дефіси та необов'язковий «+» на початку";
  }
  return null;
}

function validateEmail(value) {
  if (value == null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    return "Вкажіть коректну адресу електронної пошти";
  }
  const email = value.trim();
  if (!email) {
    return null;
  }
  if (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return "Вкажіть коректну адресу електронної пошти";
  }
  return null;
}

function validateEnum(value, allowedValues, label, optional) {
  if (optional && (value == null || value === "")) {
    return null;
  }
  return allowedValues.includes(value)
    ? null
    : `Оберіть коректне значення для поля «${label}»`;
}

function validateNumber(value, label, min, max, options = {}) {
  if (typeof value !== "string" && typeof value !== "number") {
    return `Поле «${label}» має бути числом`;
  }
  const raw = String(value).trim();
  if (!raw) {
    return `Поле «${label}» є обов'язковим`;
  }

  const number = Number(raw);
  if (!Number.isFinite(number)) {
    return `Поле «${label}» має бути числом`;
  }
  if (options.integer && !Number.isInteger(number)) {
    return `Поле «${label}» має бути цілим числом`;
  }
  if (number < min || number > max) {
    return `Поле «${label}» має бути від ${min} до ${max}`;
  }
  if (options.maxDecimalPlaces != null) {
    const decimalPattern = new RegExp(`^\\+?\\d+(?:\\.\\d{1,${options.maxDecimalPlaces}})?$`);
    if (!decimalPattern.test(raw)) {
      return `Поле «${label}» може містити не більше ${options.maxDecimalPlaces} знаків після крапки`;
    }
  }
  return null;
}

function isValidDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return false;
  }
  const year = Number(date.slice(0, 4));
  if (year < 1000 || year > 9999) {
    return false;
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function localDateString(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function validateDate(value, label, options = {}) {
  if (value != null && typeof value !== "string") {
    return `Вкажіть коректну дату для поля «${label}»`;
  }
  const date = value == null ? "" : value.trim();
  if (!date) {
    return options.required ? `${label} є обов'язковою` : null;
  }
  if (!isValidDate(date)) {
    return `Вкажіть коректну дату для поля «${label}»`;
  }
  if (options.minDate && date < options.minDate) {
    return `${label} не може бути раніше ${options.minDate}`;
  }
  if (options.maxToday && date > localDateString()) {
    return `${label} не може бути в майбутньому`;
  }
  return null;
}

function parseLocalDateTime(value) {
  if (typeof value !== "string") {
    return null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    value.trim()
  );
  if (!match) {
    return null;
  }

  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText || 0);

  if (!isValidDate(`${yearText}-${monthText}-${dayText}`) || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, second, 0);
  return date;
}

function validateDateTime(value, label) {
  return parseLocalDateTime(value)
    ? null
    : `Вкажіть коректну дату й час для поля «${label}»`;
}

function validateConsultationTiming(value, status) {
  const date = parseLocalDateTime(value);
  if (!date) {
    return "Вкажіть коректну дату й час консультації";
  }
  const now = Date.now();
  if (status === "Проведена" && date.getTime() > now) {
    return "Проведена консультація не може бути в майбутньому";
  }
  if (status === "Запланована" && date.getTime() < now) {
    return "Запланована консультація не може бути в минулому";
  }
  return null;
}

function validateId(value, label, optional = false) {
  if (optional && (value == null || value === "")) {
    return null;
  }
  if (typeof value !== "string" && typeof value !== "number") {
    return `Оберіть коректне значення для поля «${label}»`;
  }
  if (typeof value === "string" && !/^\d+$/.test(value)) {
    return `Оберіть коректне значення для поля «${label}»`;
  }
  const id = Number(value);
  return Number.isInteger(id) && id > 0
    ? null
    : `Оберіть коректне значення для поля «${label}»`;
}

module.exports = {
  validateRequiredText,
  validateOptionalText,
  validatePhone,
  validateEmail,
  validateEnum,
  validateNumber,
  validateDate,
  validateDateTime,
  validateConsultationTiming,
  validateId,
};
