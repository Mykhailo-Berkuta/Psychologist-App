DROP DATABASE IF EXISTS Psychologist;

-- Створення бази даних з кодуванням для українського тексту
CREATE DATABASE Psychologist
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;
USE Psychologist;

-- Таблиця Client: клієнти
CREATE TABLE Client (
  client_id INT PRIMARY KEY AUTO_INCREMENT,
  full_name VARCHAR(150) NOT NULL,
  birth_date DATE,
  gender VARCHAR(20),
  phone VARCHAR(20) NOT NULL,
  email VARCHAR(255),
  contact_source VARCHAR(100),
  contact_method VARCHAR(50) NOT NULL,
  registration_date DATE NOT NULL DEFAULT (CURRENT_DATE),
  status VARCHAR(50) NOT NULL,
  CONSTRAINT chk_client_gender
    CHECK (gender IS NULL OR gender IN ('Жінка', 'Чоловік', 'Інше')),
  CONSTRAINT chk_client_contact_method
    CHECK (contact_method IN ('Телефон', 'Telegram', 'Email')),
  CONSTRAINT chk_client_status
    CHECK (status IN ('Активний', 'На паузі', 'Завершив терапію'))
);

-- Таблиця Specialist: фахівці
CREATE TABLE Specialist (
  specialist_id INT PRIMARY KEY AUTO_INCREMENT,
  full_name VARCHAR(150) NOT NULL,
  specialization VARCHAR(150) NOT NULL,
  education VARCHAR(255) NOT NULL,
  experience_years INT NOT NULL,
  phone VARCHAR(20) NOT NULL,
  email VARCHAR(255),
  status VARCHAR(50) NOT NULL,
  CONSTRAINT chk_specialist_experience
    CHECK (experience_years >= 0),
  CONSTRAINT chk_specialist_status
    CHECK (status IN ('Працює', 'У відпустці', 'Не працює'))
);

-- Таблиця ServiceType: види консультацій
CREATE TABLE ServiceType (
  service_id INT PRIMARY KEY AUTO_INCREMENT,
  service_name VARCHAR(150) NOT NULL,
  format VARCHAR(50) NOT NULL,
  duration_min INT NOT NULL,
  price DECIMAL(8,2) NOT NULL,
  description VARCHAR(255),
  CONSTRAINT uq_ServiceType_name_format UNIQUE (service_name, format),
  CONSTRAINT chk_service_type_duration CHECK (duration_min > 0),
  CONSTRAINT chk_service_type_price CHECK (price >= 0)
);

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
  cancel_reason VARCHAR(255),
  notes VARCHAR(500),
  active_slot DATETIME GENERATED ALWAYS AS (
    CASE
      WHEN status IN ('Запланована', 'Проведена') THEN consultation_date
      ELSE NULL
    END
  ) STORED COMMENT 'Слот, який займає час психолога; для скасованих і перенесених він NULL.',
  CONSTRAINT uq_Consultation_specialist_active_slot UNIQUE (specialist_id, active_slot),
  CONSTRAINT chk_consultation_status
    CHECK (status IN ('Запланована', 'Проведена', 'Скасована', 'Перенесена')),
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
  CONSTRAINT fk_Consultation_ServiceType
    FOREIGN KEY (service_id) REFERENCES ServiceType (service_id) ON DELETE SET NULL
);

-- Таблиця Payment: оплати
CREATE TABLE Payment (
  payment_id INT PRIMARY KEY AUTO_INCREMENT,
  consultation_id INT NOT NULL,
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
    FOREIGN KEY (consultation_id) REFERENCES Consultation (consultation_id) ON DELETE RESTRICT
);

-- Таблиця Reminder: нагадування
CREATE TABLE Reminder (
  reminder_id INT PRIMARY KEY AUTO_INCREMENT,
  consultation_id INT NOT NULL,
  reminder_type VARCHAR(30) NOT NULL,
  channel VARCHAR(30) NOT NULL,
  sent_time DATETIME NOT NULL COMMENT 'Планований час відправлення; після відправлення — фактичний час.',
  delivery_status VARCHAR(30) NOT NULL DEFAULT 'Очікує',
  message_text TEXT NOT NULL,
  CONSTRAINT chk_reminder_type
    CHECK (reminder_type IN ('За добу', 'За годину')),
  CONSTRAINT chk_reminder_channel
    CHECK (channel IN ('SMS', 'Telegram', 'Email')),
  CONSTRAINT chk_reminder_delivery_status
    CHECK (delivery_status IN ('Очікує', 'Надіслано', 'Помилка')),
  CONSTRAINT fk_Reminder_Consultation
    FOREIGN KEY (consultation_id) REFERENCES Consultation (consultation_id) ON DELETE CASCADE
);

-- Таблиця Topic: теми консультацій
CREATE TABLE Topic (
  topic_id INT PRIMARY KEY AUTO_INCREMENT,
  topic_name VARCHAR(150) NOT NULL UNIQUE,
  category VARCHAR(100),
  description TEXT
);

-- Таблиця ConsultationTopic: зв'язок консультацій із темами
CREATE TABLE ConsultationTopic (
  consultation_id INT NOT NULL,
  topic_id INT NOT NULL,
  PRIMARY KEY (consultation_id, topic_id),
  CONSTRAINT fk_ConsultationTopic_Consultation
    FOREIGN KEY (consultation_id) REFERENCES Consultation (consultation_id) ON DELETE CASCADE,
  CONSTRAINT fk_ConsultationTopic_Topic
    FOREIGN KEY (topic_id) REFERENCES Topic (topic_id) ON DELETE CASCADE
);

-- Індекси для пошуку за датою та станом доставки
CREATE INDEX idx_Consultation_consultation_date ON Consultation (consultation_date);
CREATE INDEX idx_Payment_payment_date ON Payment (payment_date);
CREATE INDEX idx_Reminder_delivery_status_sent_time ON Reminder (delivery_status, sent_time);

-- Тестові фахівці у таблицю Specialist
INSERT INTO Specialist
  (full_name, specialization, education, experience_years, phone, email, status)
VALUES
  ('Олена Коваль', 'Когнітивно-поведінкова терапія', 'Київський національний університет, психологія', 8, '0671000001', 'olena.koval@example.com', 'Працює'),
  ('Андрій Мельник', 'Сімейна психологія', 'Львівський національний університет, психологія', 5, '0671000002', 'andrii.melnyk@example.com', 'У відпустці'),
  ('Марія Бондар', 'Дитяча психологія', 'Харківський національний університет, психологія', 12, '0671000003', 'maria.bondar@example.com', 'Працює');

-- Тестові клієнти у таблицю Client
INSERT INTO Client
  (full_name, birth_date, gender, phone, email, contact_source, contact_method, registration_date, status)
VALUES
  ('Ірина Шевченко', '1990-03-14', 'Жінка', '0672000001', 'iryna.shevchenko@example.com', 'Instagram', 'Email', '2026-01-05', 'Активний'),
  ('Максим Петренко', '1985-07-22', 'Чоловік', '0672000002', 'maksym.petrenko@example.com', 'Рекомендація', 'Телефон', '2026-01-10', 'Активний'),
  ('Софія Кравець', '1998-11-05', 'Жінка', '0672000003', 'sofia.kravets@example.com', 'Сайт', 'Telegram', '2026-02-01', 'На паузі'),
  ('Олександр Бойко', '1979-01-30', 'Чоловік', '0672000004', NULL, 'Рекомендація', 'Телефон', '2026-02-15', 'Завершив терапію'),
  ('Дарина Ткаченко', '2000-09-18', 'Жінка', '0672000005', 'daryna.tkachenko@example.com', 'Telegram', 'Telegram', '2026-03-01', 'Активний'),
  ('Назар Литвин', '1993-06-11', 'Інше', '0672000006', 'nazar.lytvyn@example.com', 'Facebook', 'Email', '2026-03-12', 'На паузі'),
  ('Юлія Романюк', '1988-12-02', 'Жінка', '0672000007', 'yuliia.romaniuk@example.com', 'Вебсайт', 'Телефон', '2026-04-01', 'Активний');

-- Тестові види консультацій у таблицю ServiceType
INSERT INTO ServiceType
  (service_name, format, duration_min, price, description)
VALUES
  ('Первинна консультація', 'Онлайн', 60, 800.00, 'Знайомство та визначення запиту'),
  ('Індивідуальна терапія', 'Онлайн', 50, 1000.00, 'Індивідуальна сесія онлайн'),
  ('Індивідуальна терапія', 'Офлайн', 50, 1200.00, 'Індивідуальна сесія в кабінеті'),
  ('Сімейна консультація', 'Офлайн', 90, 1800.00, 'Консультація для пари або сім’ї'),
  ('Кризова консультація', 'Онлайн', 40, 700.00, 'Термінова психологічна підтримка'),
  ('Групова консультація', 'Онлайн', 90, 600.00, 'Терапевтична групова зустріч');

-- Тестові консультації у таблицю Consultation, зокрема один запис без послуги
INSERT INTO Consultation
  (client_id, specialist_id, service_id, consultation_date, status, meeting_place, agreed_price, cancel_reason, notes)
VALUES
  (1, 1, 1, '2026-01-15 10:00:00', 'Проведена', 'Google Meet', 800.00, NULL, 'Запит щодо тривожності'),
  (1, 1, 2, '2026-01-22 10:00:00', 'Проведена', 'Google Meet', 1000.00, NULL, 'Робота з особистими межами'),
  (2, 2, 3, '2026-02-03 12:00:00', 'Проведена', 'Кабінет 2', 1200.00, NULL, 'Профілактика вигорання'),
  (2, 2, 4, '2026-02-10 12:00:00', 'Скасована', 'Кабінет 2', 1800.00, 'Клієнт захворів', NULL),
  (1, 3, 5, '2026-12-20 14:00:00', 'Запланована', 'Google Meet', 700.00, NULL, 'Підтримка у кризовій ситуації'),
  (1, 1, NULL, '2026-12-21 11:00:00', 'Запланована', 'Кабінет 1', 900.00, NULL, 'Послугу буде уточнено'),
  (5, 3, 6, '2026-12-22 15:00:00', 'Перенесена', 'Google Meet', 600.00, NULL, 'Узгодити нову дату'),
  (6, 3, 1, '2026-03-06 10:00:00', 'Проведена', 'Google Meet', 800.00, NULL, 'Адаптація до змін'),
  (1, 3, 2, '2026-12-23 11:00:00', 'Запланована', 'Google Meet', 1000.00, NULL, 'Наступна індивідуальна сесія'),
  (4, 1, 5, '2026-04-02 09:00:00', 'Скасована', 'Google Meet', 700.00, 'Клієнт попросив скасувати зустріч', NULL),
  (5, 2, 3, '2026-04-10 13:00:00', 'Проведена', 'Кабінет 2', 1200.00, NULL, 'Робота із самооцінкою'),
  (5, 3, 1, '2026-12-24 14:00:00', 'Запланована', 'Google Meet', 800.00, NULL, 'Підсумкова консультація');

-- Тестові оплати, включно з передоплатами, оплатами та поверненнями
INSERT INTO Payment
  (consultation_id, payment_date, amount, payment_method, payment_type, receipt_number)
VALUES
  (1, '2026-01-15', 800.00, 'Картка', 'Оплата', 'RCPT-2026-0001'),
  (2, '2026-01-20', 500.00, 'Переказ', 'Передоплата', 'RCPT-2026-0002'),
  (2, '2026-01-22', 500.00, 'Картка', 'Оплата', 'RCPT-2026-0003'),
  (3, '2026-02-03', 1200.00, 'Готівка', 'Оплата', 'RCPT-2026-0004'),
  (4, '2026-02-08', 300.00, 'Переказ', 'Передоплата', 'RCPT-2026-0005'),
  (4, '2026-02-10', 300.00, 'Переказ', 'Повернення', 'RCPT-2026-0006'),
  (5, '2026-12-18', 350.00, 'Картка', 'Передоплата', 'RCPT-2026-0007'),
  (7, '2026-12-18', 300.00, 'Переказ', 'Передоплата', 'RCPT-2026-0008'),
  (8, '2026-03-06', 800.00, 'Готівка', 'Оплата', 'RCPT-2026-0009'),
  (10, '2026-04-01', 700.00, 'Картка', 'Передоплата', 'RCPT-2026-0010'),
  (10, '2026-04-02', 700.00, 'Картка', 'Повернення', 'RCPT-2026-0011');

-- Тестові теми
INSERT INTO Topic (topic_name, category, description)
VALUES
  ('Тривожність', 'Емоційний стан', 'Робота з тривогою та її проявами'),
  ('Особисті межі', 'Стосунки', 'Визначення та підтримка особистих меж'),
  ('Професійне вигорання', 'Робота', 'Відновлення ресурсу та профілактика вигорання'),
  ('Самооцінка', 'Саморозвиток', 'Формування реалістичного ставлення до себе'),
  ('Адаптація', 'Життєві зміни', 'Підтримка під час адаптації до змін'),
  ('Сімейні стосунки', 'Стосунки', 'Покращення взаєморозуміння в родині'),
  ('Кризові ситуації', 'Емоційний стан', 'Психологічна підтримка під час кризи'),
  ('Батьківство', 'Сім’я', 'Питання виховання та взаємодії з дітьми');

-- Зв'язки тем із консультаціями; для деяких консультацій указано кілька тем
INSERT INTO ConsultationTopic (consultation_id, topic_id)
VALUES
  (1, 1),
  (1, 2),
  (2, 2),
  (2, 4),
  (3, 3),
  (4, 6),
  (5, 7),
  (6, 5),
  (7, 3),
  (8, 5),
  (8, 1),
  (9, 4),
  (10, 6),
  (11, 4),
  (12, 8);

-- Тестові нагадування з різними каналами та станами доставки
INSERT INTO Reminder
  (consultation_id, reminder_type, channel, sent_time, delivery_status, message_text)
VALUES
  (1, 'За добу', 'Email', '2026-01-14 10:00:00', 'Надіслано', 'Нагадуємо про консультацію 15.01.2026 о 10:00.'),
  (2, 'За годину', 'Telegram', '2026-01-22 09:00:00', 'Помилка', 'Нагадуємо про консультацію 22.01.2026 о 10:00.'),
  (5, 'За добу', 'SMS', '2026-12-19 14:00:00', 'Очікує', 'Нагадуємо про консультацію 20.12.2026 о 14:00.'),
  (5, 'За годину', 'Email', '2026-12-20 13:00:00', 'Очікує', 'Нагадуємо про консультацію 20.12.2026 о 14:00.'),
  (8, 'За добу', 'SMS', '2026-03-05 10:00:00', 'Надіслано', 'Нагадуємо про консультацію 06.03.2026 о 10:00.'),
  (12, 'За годину', 'Telegram', '2026-12-24 13:00:00', 'Очікує', 'Нагадуємо про консультацію 24.12.2026 о 14:00.');
