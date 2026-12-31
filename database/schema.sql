-- Лише створення структури у ЗАЗДАЛЕГІДЬ вибраній порожній базі MySQL.
-- Приклад (окремо, один раз): CREATE DATABASE Psychologist CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
-- Потім виберіть створену базу. Для наявної бази використовуйте міграції 001–003 за README.
-- Тут немає видалення бази, очищення таблиць або демонстраційних записів.

-- Таблиця Client: клієнти
CREATE TABLE Client (
  client_id INT PRIMARY KEY AUTO_INCREMENT,
  last_name VARCHAR(150) NOT NULL,
  first_name VARCHAR(150) NOT NULL,
  patronymic VARCHAR(150),
  full_name VARCHAR(150) GENERATED ALWAYS AS (CONCAT_WS(' ',last_name,first_name,patronymic)) VIRTUAL,
  birth_date DATE,
  gender VARCHAR(20),
  phone VARCHAR(20) NOT NULL,
  email VARCHAR(255),
  contact_source VARCHAR(100),
  contact_method VARCHAR(50) NOT NULL,
  registration_date DATE NOT NULL DEFAULT (CURRENT_DATE),
  status VARCHAR(50) NOT NULL,
  CONSTRAINT chk_client_name_last CHECK (REGEXP_LIKE(last_name,'^[^[:space:][:cntrl:][:digit:]<>]+( [^[:space:][:cntrl:][:digit:]<>]+)*$')),
  CONSTRAINT chk_client_name_first CHECK (REGEXP_LIKE(first_name,'^[^[:space:][:cntrl:][:digit:]<>]+( [^[:space:][:cntrl:][:digit:]<>]+)*$')),
  CONSTRAINT chk_client_name_patronymic CHECK (patronymic IS NULL OR REGEXP_LIKE(patronymic,'^[^[:space:][:cntrl:][:digit:]<>]+( [^[:space:][:cntrl:][:digit:]<>]+)*$')),
  CONSTRAINT chk_client_name_length CHECK (CHAR_LENGTH(CONCAT_WS(' ',last_name,first_name,patronymic)) <= 150),
  CONSTRAINT chk_client_gender
    CHECK (gender IS NULL OR gender IN ('Жінка', 'Чоловік', 'Інше')),
  CONSTRAINT chk_client_contact_method
    CHECK (contact_method IN ('Телефон', 'Telegram', 'Email')),
  CONSTRAINT chk_client_status
    CHECK (status IN ('Активний', 'На паузі', 'Завершив терапію'))
) ENGINE=InnoDB;

-- Таблиця Specialist: фахівці
CREATE TABLE Specialist (
  specialist_id INT PRIMARY KEY AUTO_INCREMENT,
  last_name VARCHAR(150) NOT NULL,
  first_name VARCHAR(150) NOT NULL,
  patronymic VARCHAR(150),
  full_name VARCHAR(150) GENERATED ALWAYS AS (CONCAT_WS(' ',last_name,first_name,patronymic)) VIRTUAL,
  specialization VARCHAR(150) NOT NULL,
  education VARCHAR(255) NOT NULL,
  experience_years INT NOT NULL,
  phone VARCHAR(20) NOT NULL,
  email VARCHAR(255),
  status VARCHAR(50) NOT NULL,
  CONSTRAINT chk_specialist_name_last CHECK (REGEXP_LIKE(last_name,'^[^[:space:][:cntrl:][:digit:]<>]+( [^[:space:][:cntrl:][:digit:]<>]+)*$')),
  CONSTRAINT chk_specialist_name_first CHECK (REGEXP_LIKE(first_name,'^[^[:space:][:cntrl:][:digit:]<>]+( [^[:space:][:cntrl:][:digit:]<>]+)*$')),
  CONSTRAINT chk_specialist_name_patronymic CHECK (patronymic IS NULL OR REGEXP_LIKE(patronymic,'^[^[:space:][:cntrl:][:digit:]<>]+( [^[:space:][:cntrl:][:digit:]<>]+)*$')),
  CONSTRAINT chk_specialist_name_length CHECK (CHAR_LENGTH(CONCAT_WS(' ',last_name,first_name,patronymic)) <= 150),
  CONSTRAINT chk_specialist_experience
    CHECK (experience_years >= 0),
  CONSTRAINT chk_specialist_status
    CHECK (status IN ('Працює', 'У відпустці', 'Не працює'))
) ENGINE=InnoDB;

-- Таблиця ServiceType: види консультацій
CREATE TABLE ServiceType (
  service_id INT PRIMARY KEY AUTO_INCREMENT,
  service_name VARCHAR(150) NOT NULL,
  format VARCHAR(50) NOT NULL,
  duration_min INT NOT NULL,
  price DECIMAL(8,2) NOT NULL,
  description VARCHAR(255),
  is_archived TINYINT(1) NOT NULL DEFAULT 0,
  CONSTRAINT chk_service_type_format CHECK (format IN ('Онлайн', 'Офлайн')),
  CONSTRAINT chk_service_type_archived CHECK (is_archived IN (0, 1)),
  CONSTRAINT uq_ServiceType_name_format UNIQUE (service_name, format),
  CONSTRAINT chk_service_type_duration CHECK (duration_min > 0),
  CONSTRAINT chk_service_type_price CHECK (price >= 0)
) ENGINE=InnoDB;

-- Таблиця Consultation: записи на консультації
CREATE TABLE Consultation (
  consultation_id INT PRIMARY KEY AUTO_INCREMENT,
  client_id INT NOT NULL,
  specialist_id INT NOT NULL,
  service_id INT,
  consultation_date DATETIME NOT NULL,
  status VARCHAR(50) NOT NULL,
  meeting_place VARCHAR(255),
  agreed_price DECIMAL(8,2) NOT NULL,
  agreed_duration_min INT DEFAULT NULL
    COMMENT 'Тривалість конкретної консультації, незалежна від поточної послуги.',
  agreed_duration_is_estimated TINYINT(1) NOT NULL DEFAULT 0
    COMMENT '1: оцінка зі старих даних під час міграції; 0: збережена під час запису.',
  rescheduled_from_id INT,
  reschedule_reason VARCHAR(255),
  cancel_reason VARCHAR(255),
  notes VARCHAR(500),
  active_slot DATETIME GENERATED ALWAYS AS (
    CASE
      WHEN status IN ('Запланована', 'Підтверджена', 'Проведена', 'Неявка') THEN consultation_date
      ELSE NULL
    END
  ) STORED COMMENT 'Зайнятий початок консультації; для скасованих і перенесених він NULL.',
  CONSTRAINT uq_Consultation_specialist_active_slot UNIQUE (specialist_id, active_slot),
  CONSTRAINT uq_Consultation_client_active_slot UNIQUE (client_id, active_slot),
  CONSTRAINT uq_Consultation_rescheduled_from UNIQUE (rescheduled_from_id),
  CONSTRAINT chk_consultation_status_v2
    CHECK (status IN ('Запланована', 'Підтверджена', 'Проведена', 'Скасована', 'Перенесена', 'Неявка')),
  CONSTRAINT chk_consultation_agreed_duration
    CHECK (agreed_duration_min IS NOT NULL AND agreed_duration_min > 0),
  CONSTRAINT chk_consultation_duration_estimated
    CHECK (agreed_duration_is_estimated IN (0, 1)),
  CONSTRAINT chk_consultation_reschedule_reason
    CHECK (reschedule_reason IS NULL OR TRIM(reschedule_reason) <> ''),
  CONSTRAINT chk_consultation_agreed_price CHECK (agreed_price >= 0),
  CONSTRAINT chk_consultation_cancel_reason
    CHECK (
      status <> 'Скасована'
      OR (cancel_reason IS NOT NULL AND TRIM(cancel_reason) <> '')
    ),
  CONSTRAINT fk_Consultation_Client
    FOREIGN KEY (client_id) REFERENCES Client (client_id) ON DELETE RESTRICT,
  CONSTRAINT fk_Consultation_Specialist
    FOREIGN KEY (specialist_id) REFERENCES Specialist (specialist_id) ON DELETE RESTRICT,
  CONSTRAINT fk_Consultation_ServiceType_history
    FOREIGN KEY (service_id) REFERENCES ServiceType (service_id) ON DELETE RESTRICT,
  CONSTRAINT fk_Consultation_rescheduled_from
    FOREIGN KEY (rescheduled_from_id) REFERENCES Consultation (consultation_id) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- Таблиця Payment: оплати
CREATE TABLE Payment (
  payment_id INT PRIMARY KEY AUTO_INCREMENT,
  consultation_id INT NOT NULL,
  origin_consultation_id INT
    COMMENT 'Консультація на момент реєстрації платежу; NULL для невідомих старих записів.',
  payment_date DATE NOT NULL,
  amount DECIMAL(8,2) NOT NULL,
  payment_method VARCHAR(50) NOT NULL,
  payment_type VARCHAR(50) NOT NULL,
  receipt_number VARCHAR(30) NOT NULL UNIQUE,
  CONSTRAINT chk_payment_amount CHECK (amount > 0),
  CONSTRAINT chk_payment_method
    CHECK (payment_method IN ('Готівка', 'Картка', 'Переказ')),
  CONSTRAINT chk_payment_type
    CHECK (payment_type IN ('Передоплата', 'Оплата', 'Повернення')),
  CONSTRAINT fk_Payment_Consultation
    FOREIGN KEY (consultation_id) REFERENCES Consultation (consultation_id) ON DELETE RESTRICT,
  CONSTRAINT fk_Payment_origin_consultation
    FOREIGN KEY (origin_consultation_id) REFERENCES Consultation (consultation_id) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- Таблиця Reminder: нагадування
CREATE TABLE Reminder (
  reminder_id INT PRIMARY KEY AUTO_INCREMENT,
  consultation_id INT NOT NULL,
  reminder_type VARCHAR(30) NOT NULL,
  channel VARCHAR(30) NOT NULL,
  sent_time DATETIME NOT NULL COMMENT 'Планований час відправлення; після відправлення — фактичний час.',
  delivery_status VARCHAR(30) NOT NULL DEFAULT 'Очікує',
  message_text TEXT NOT NULL,
  dispatch_state VARCHAR(12) NOT NULL DEFAULT 'ready' COMMENT 'ready, claimed, cancelled, unknown',
  scheduled_at DATETIME NULL COMMENT 'Окремий плановий час; NULL для старих записів',
  attempt_started_at DATETIME NULL,
  simulated_at DATETIME NULL COMMENT 'Фактичний час успішної імітації, не зовнішньої доставки',
  attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
  claim_token CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  active_dispatch VARCHAR(30) GENERATED ALWAYS AS (CASE WHEN scheduled_at IS NOT NULL AND dispatch_state IN ('ready','claimed') AND delivery_status IN ('Очікує','Помилка') THEN reminder_type ELSE NULL END) STORED,
  CONSTRAINT chk_reminder_dispatch_state CHECK (dispatch_state IN ('ready','claimed','cancelled','unknown')),
  CONSTRAINT chk_reminder_claim CHECK ((dispatch_state='claimed' AND claim_token IS NOT NULL AND attempt_started_at IS NOT NULL AND scheduled_at IS NOT NULL) OR (dispatch_state<>'claimed' AND claim_token IS NULL)),
  CONSTRAINT uq_Reminder_active_dispatch UNIQUE (consultation_id, active_dispatch),
  INDEX idx_Reminder_dispatch_due (dispatch_state, delivery_status, scheduled_at),
  CONSTRAINT chk_reminder_type
    CHECK (reminder_type IN ('За добу', 'За годину')),
  CONSTRAINT chk_reminder_channel
    CHECK (channel IN ('SMS', 'Telegram', 'Email')),
  CONSTRAINT chk_reminder_delivery_status
    CHECK (delivery_status IN ('Очікує', 'Надіслано', 'Помилка')),
  CONSTRAINT fk_Reminder_Consultation
    FOREIGN KEY (consultation_id) REFERENCES Consultation (consultation_id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Таблиця Topic: теми консультацій
CREATE TABLE Topic (
  topic_id INT PRIMARY KEY AUTO_INCREMENT,
  topic_name VARCHAR(150) NOT NULL UNIQUE,
  category VARCHAR(100),
  description TEXT,
  is_archived TINYINT(1) NOT NULL DEFAULT 0,
  CONSTRAINT chk_topic_archived CHECK (is_archived IN (0, 1))
) ENGINE=InnoDB;

-- Таблиця ConsultationTopic: зв'язок консультацій із темами
CREATE TABLE ConsultationTopic (
  consultation_id INT NOT NULL,
  topic_id INT NOT NULL,
  PRIMARY KEY (consultation_id, topic_id),
  CONSTRAINT fk_ConsultationTopic_Consultation
    FOREIGN KEY (consultation_id) REFERENCES Consultation (consultation_id) ON DELETE CASCADE,
  CONSTRAINT fk_ConsultationTopic_Topic_history
    FOREIGN KEY (topic_id) REFERENCES Topic (topic_id) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- Індекси для пошуку за датою та станом доставки
CREATE INDEX idx_Consultation_consultation_date ON Consultation (consultation_date);
CREATE INDEX idx_Consultation_specialist_date ON Consultation (specialist_id, consultation_date);
CREATE INDEX idx_Consultation_client_date ON Consultation (client_id, consultation_date);
CREATE INDEX idx_Payment_payment_date ON Payment (payment_date);
CREATE INDEX idx_Reminder_delivery_status_sent_time ON Reminder (delivery_status, sent_time);

-- Перехідна сумісність: старий застосунок не передає нові поля.
-- До INSERT фіксуємо тривалість послуги (60 хв без послуги) та первинну
-- консультацію платежу. Явно передане значення не перезаписуємо.
-- Належне керування переходами, оплатами й інтервальними блокуваннями — окремий крок.
CREATE TRIGGER trg_Consultation_duration_before_insert
BEFORE INSERT ON Consultation FOR EACH ROW
SET NEW.agreed_duration_min = COALESCE(
  NEW.agreed_duration_min,
  (SELECT duration_min FROM ServiceType WHERE service_id = NEW.service_id),
  60
);

CREATE TRIGGER trg_Payment_origin_before_insert
BEFORE INSERT ON Payment FOR EACH ROW
SET NEW.origin_consultation_id = COALESCE(NEW.origin_consultation_id, NEW.consultation_id);
