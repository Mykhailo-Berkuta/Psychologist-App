-- Демонстраційні СИНТЕТИЧНІ записи, лише для окремої бази Psychologist_demo.
-- Спочатку створіть порожню Psychologist_demo та виконайте schema.sql у ній.
-- Процедура з транзакцією не заповнить непорожню базу і не зачепить робочу.
USE Psychologist_demo;
DROP PROCEDURE IF EXISTS Psychologist_demo.seed_psychologist_demo_001;

DELIMITER $$
CREATE PROCEDURE Psychologist_demo.seed_psychologist_demo_001()
SQL SECURITY INVOKER
BEGIN
  DECLARE demo_today DATE;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    ROLLBACK;
    RESIGNAL;
  END;

  SET demo_today = CURRENT_DATE;
  START TRANSACTION;
  IF DATABASE() <> 'Psychologist_demo' OR
     EXISTS (SELECT 1 FROM Specialist) OR EXISTS (SELECT 1 FROM Client) OR
     EXISTS (SELECT 1 FROM ServiceType) OR EXISTS (SELECT 1 FROM Consultation) OR
     EXISTS (SELECT 1 FROM Payment) OR EXISTS (SELECT 1 FROM Topic) OR
     EXISTS (SELECT 1 FROM ConsultationTopic) OR EXISTS (SELECT 1 FROM Reminder) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Seed requires an empty Psychologist_demo database';
  END IF;

  INSERT INTO Specialist
    (specialist_id, last_name, first_name, specialization, education, experience_years, phone, email, status)
  VALUES
    (1, 'Коваль', 'Олена', 'Когнітивно-поведінкова терапія', 'Київський національний університет, психологія', 8, '0671000001', 'olena.koval@example.com', 'Працює'),
    (2, 'Мельник', 'Андрій', 'Сімейна психологія', 'Львівський національний університет, психологія', 5, '0671000002', 'andrii.melnyk@example.com', 'У відпустці'),
    (3, 'Бондар', 'Марія', 'Дитяча психологія', 'Харківський національний університет, психологія', 12, '0671000003', 'maria.bondar@example.com', 'Працює');

  INSERT INTO Client
    (client_id, last_name, first_name, birth_date, gender, phone, email, contact_source, contact_method, registration_date, status)
  VALUES
    (1, 'Шевченко', 'Ірина', '1990-03-14', 'Жінка', '0672000001', 'iryna.shevchenko@example.com', 'Instagram', 'Email', DATE_SUB(demo_today, INTERVAL 180 DAY), 'Активний'),
    (2, 'Петренко', 'Максим', '1985-07-22', 'Чоловік', '0672000002', 'maksym.petrenko@example.com', 'Рекомендація', 'Телефон', DATE_SUB(demo_today, INTERVAL 170 DAY), 'Активний'),
    (3, 'Кравець', 'Софія', '1998-11-05', 'Жінка', '0672000003', 'sofia.kravets@example.com', 'Сайт', 'Telegram', DATE_SUB(demo_today, INTERVAL 160 DAY), 'На паузі'),
    (4, 'Бойко', 'Олександр', '1979-01-30', 'Чоловік', '0672000004', NULL, 'Рекомендація', 'Телефон', DATE_SUB(demo_today, INTERVAL 150 DAY), 'Завершив терапію'),
    (5, 'Ткаченко', 'Дарина', '2000-09-18', 'Жінка', '0672000005', 'daryna.tkachenko@example.com', 'Telegram', 'Telegram', DATE_SUB(demo_today, INTERVAL 140 DAY), 'Активний'),
    (6, 'Литвин', 'Назар', '1993-06-11', 'Інше', '0672000006', 'nazar.lytvyn@example.com', 'Facebook', 'Email', DATE_SUB(demo_today, INTERVAL 130 DAY), 'На паузі'),
    (7, 'Романюк', 'Юлія', '1988-12-02', 'Жінка', '0672000007', 'yuliia.romaniuk@example.com', 'Вебсайт', 'Телефон', DATE_SUB(demo_today, INTERVAL 120 DAY), 'Активний');

  INSERT INTO ServiceType
    (service_id, service_name, format, duration_min, price, description)
  VALUES
    (1, 'Первинна консультація', 'Онлайн', 60, 800.00, 'Знайомство та визначення запиту'),
    (2, 'Індивідуальна терапія', 'Онлайн', 50, 1000.00, 'Індивідуальна сесія онлайн'),
    (3, 'Індивідуальна терапія', 'Офлайн', 50, 1200.00, 'Індивідуальна сесія в кабінеті'),
    (4, 'Сімейна консультація', 'Офлайн', 90, 1800.00, 'Консультація для пари або сім’ї'),
    (5, 'Кризова консультація', 'Онлайн', 40, 700.00, 'Термінова психологічна підтримка'),
    (6, 'Групова консультація', 'Онлайн', 90, 600.00, 'Терапевтична групова зустріч');

  -- Закриті записи у минулому, майбутні записи відносно дати запуску seed.
  INSERT INTO Consultation
    (consultation_id, client_id, specialist_id, service_id, consultation_date, status, meeting_place, agreed_price,
     cancel_reason, reschedule_reason, notes)
  VALUES
    (1, 1, 1, 1, TIMESTAMP(DATE_SUB(demo_today, INTERVAL 30 DAY), '10:00:00'), 'Проведена', 'Google Meet', 800.00, NULL, NULL, 'Демонстраційний запис'),
    (2, 1, 1, 2, TIMESTAMP(DATE_SUB(demo_today, INTERVAL 23 DAY), '10:00:00'), 'Проведена', 'Google Meet', 1000.00, NULL, NULL, NULL),
    (3, 2, 2, 3, TIMESTAMP(DATE_SUB(demo_today, INTERVAL 20 DAY), '12:00:00'), 'Проведена', 'Кабінет 2', 1200.00, NULL, NULL, NULL),
    (4, 2, 2, 4, TIMESTAMP(DATE_SUB(demo_today, INTERVAL 15 DAY), '12:00:00'), 'Скасована', 'Кабінет 2', 1800.00, 'Клієнт скасував зустріч', NULL, NULL),
    (5, 1, 3, 5, TIMESTAMP(DATE_ADD(demo_today, INTERVAL 3 DAY), '14:00:00'), 'Запланована', 'Google Meet', 700.00, NULL, NULL, NULL),
    (6, 1, 1, NULL, TIMESTAMP(DATE_ADD(demo_today, INTERVAL 4 DAY), '11:00:00'), 'Запланована', 'Кабінет 1', 900.00, NULL, NULL, 'Послугу буде уточнено'),
    (7, 5, 3, 6, TIMESTAMP(DATE_ADD(demo_today, INTERVAL 2 DAY), '15:00:00'), 'Перенесена', 'Google Meet', 600.00, NULL, 'Узгоджено нову дату', NULL),
    (8, 6, 3, 1, TIMESTAMP(DATE_SUB(demo_today, INTERVAL 12 DAY), '10:00:00'), 'Проведена', 'Google Meet', 800.00, NULL, NULL, NULL),
    (9, 1, 3, 2, TIMESTAMP(DATE_ADD(demo_today, INTERVAL 5 DAY), '11:00:00'), 'Підтверджена', 'Google Meet', 1000.00, NULL, NULL, NULL),
    (10, 4, 1, 5, TIMESTAMP(DATE_SUB(demo_today, INTERVAL 9 DAY), '09:00:00'), 'Скасована', 'Google Meet', 700.00, 'Клієнт попросив скасувати зустріч', NULL, NULL),
    (11, 5, 2, 3, TIMESTAMP(DATE_SUB(demo_today, INTERVAL 8 DAY), '13:00:00'), 'Проведена', 'Кабінет 2', 1200.00, NULL, NULL, NULL),
    (12, 5, 3, 1, TIMESTAMP(DATE_ADD(demo_today, INTERVAL 7 DAY), '14:00:00'), 'Запланована', 'Google Meet', 800.00, NULL, NULL, NULL),
    (14, 7, 1, 1, TIMESTAMP(DATE_SUB(demo_today, INTERVAL 2 DAY), '15:00:00'), 'Неявка', 'Google Meet', 0.00, NULL, NULL, 'Безоплатна консультація'),
    (15, 7, 1, 1, TIMESTAMP(DATE_SUB(demo_today, INTERVAL 1 DAY), '15:00:00'), 'Проведена', 'Google Meet', 0.00, NULL, NULL, 'Безоплатна консультація');

  INSERT INTO Consultation
    (consultation_id, client_id, specialist_id, service_id, consultation_date, status, meeting_place, agreed_price, rescheduled_from_id)
  VALUES
    (13, 5, 3, 6, TIMESTAMP(DATE_ADD(demo_today, INTERVAL 6 DAY), '15:00:00'), 'Запланована', 'Google Meet', 600.00, 7);

  -- Історична оплата проведених платних зустрічей передує даті початку.
  INSERT INTO Payment
    (consultation_id, origin_consultation_id, payment_date, amount, payment_method, payment_type, receipt_number)
  VALUES
    (1, 1, DATE_SUB(demo_today, INTERVAL 31 DAY), 800.00, 'Картка', 'Оплата', 'RCPT-DEMO-0001'),
    (2, 2, DATE_SUB(demo_today, INTERVAL 25 DAY), 500.00, 'Переказ', 'Передоплата', 'RCPT-DEMO-0002'),
    (2, 2, DATE_SUB(demo_today, INTERVAL 24 DAY), 500.00, 'Картка', 'Оплата', 'RCPT-DEMO-0003'),
    (3, 3, DATE_SUB(demo_today, INTERVAL 21 DAY), 1200.00, 'Готівка', 'Оплата', 'RCPT-DEMO-0004'),
    (4, 4, DATE_SUB(demo_today, INTERVAL 17 DAY), 300.00, 'Переказ', 'Передоплата', 'RCPT-DEMO-0005'),
    (4, 4, DATE_SUB(demo_today, INTERVAL 16 DAY), 300.00, 'Переказ', 'Повернення', 'RCPT-DEMO-0006'),
    (5, 5, demo_today, 350.00, 'Картка', 'Передоплата', 'RCPT-DEMO-0007'),
    (13, 7, demo_today, 300.00, 'Переказ', 'Передоплата', 'RCPT-DEMO-0008'),
    (8, 8, DATE_SUB(demo_today, INTERVAL 13 DAY), 800.00, 'Готівка', 'Оплата', 'RCPT-DEMO-0009'),
    (10, 10, DATE_SUB(demo_today, INTERVAL 11 DAY), 700.00, 'Картка', 'Передоплата', 'RCPT-DEMO-0010'),
    (10, 10, DATE_SUB(demo_today, INTERVAL 10 DAY), 700.00, 'Картка', 'Повернення', 'RCPT-DEMO-0011'),
    (11, 11, DATE_SUB(demo_today, INTERVAL 9 DAY), 1200.00, 'Картка', 'Оплата', 'RCPT-DEMO-0012');

  INSERT INTO Topic (topic_id, topic_name, category, description)
  VALUES
    (1, 'Тривожність', 'Емоційний стан', 'Робота з тривогою та її проявами'),
    (2, 'Особисті межі', 'Стосунки', 'Визначення та підтримка особистих меж'),
    (3, 'Професійне вигорання', 'Робота', 'Відновлення ресурсу та профілактика вигорання'),
    (4, 'Самооцінка', 'Саморозвиток', 'Формування реалістичного ставлення до себе'),
    (5, 'Адаптація', 'Життєві зміни', 'Підтримка під час адаптації до змін'),
    (6, 'Сімейні стосунки', 'Стосунки', 'Покращення взаєморозуміння в родині'),
    (7, 'Кризові ситуації', 'Емоційний стан', 'Психологічна підтримка під час кризи'),
    (8, 'Батьківство', 'Сім’я', 'Питання виховання та взаємодії з дітьми');

  INSERT INTO ConsultationTopic (consultation_id, topic_id)
  VALUES (1, 1), (1, 2), (2, 2), (2, 4), (3, 3), (4, 6), (5, 7), (6, 5),
         (7, 3), (8, 5), (8, 1), (9, 4), (10, 6), (11, 4), (12, 8), (13, 3);

  INSERT INTO Reminder (consultation_id, reminder_type, channel, sent_time, scheduled_at, delivery_status, message_text)
  SELECT c.consultation_id, r.reminder_type,
    CASE cl.contact_method WHEN 'Телефон' THEN 'SMS' ELSE cl.contact_method END,
    DATE_SUB(c.consultation_date, INTERVAL r.hours_before HOUR), DATE_SUB(c.consultation_date, INTERVAL r.hours_before HOUR), 'Очікує',
    CONCAT('Нагадуємо про консультацію ', DATE_FORMAT(c.consultation_date, '%d.%m.%Y о %H:%i'), ' (психолог ', sp.full_name, ')', IF(c.meeting_place IS NULL OR c.meeting_place='', '', CONCAT(CHAR(10),'Місце: ', c.meeting_place)))
  FROM Consultation c
  JOIN Client cl ON cl.client_id = c.client_id
  JOIN Specialist sp ON sp.specialist_id=c.specialist_id
  CROSS JOIN (SELECT 'За добу' AS reminder_type, 24 AS hours_before
              UNION ALL SELECT 'За годину', 1) r
  WHERE c.status IN ('Запланована', 'Підтверджена')
    AND DATE_SUB(c.consultation_date, INTERVAL r.hours_before HOUR)>=NOW();

  COMMIT;
END$$
DELIMITER ;

CALL Psychologist_demo.seed_psychologist_demo_001();
DROP PROCEDURE Psychologist_demo.seed_psychologist_demo_001;
