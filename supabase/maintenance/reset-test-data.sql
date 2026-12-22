-- Полная очистка рабочих данных перед реальным запуском.
-- Удаляет: склад (тара, движения, продажи, запчасти, оптовики), заказы и всё,
-- что на них висит (позиции, QR, начисления, бланки, напоминания, доп. услуги),
-- платежи, смены, записи, уведомления, пробеги, документы, клиентов, машины,
-- кабинеты приложения.
-- НЕ трогает: products (каталог масел с наценками), app_settings, employees,
-- managers, audit_events, system_errors, кэши подбора.
--
-- Одна транзакция: либо всё, либо ничего. Порядок — от зависимых к родителям.

begin;

-- 1. Движения склада и продажи: ссылаются и на тару, и на заказы — первыми.
delete from stock_movements;
delete from oil_sales;

-- 2. Заказы и всё, что на них висит. Позиции работ ссылаются на бочки,
-- поэтому тара удаляется после них (шаг 3).
-- Оценки и возвраты ссылаются на работы — раньше самих работ.
delete from job_ratings;
delete from payment_refunds;
delete from job_inspections;
delete from service_reminders;
delete from service_job_records;
delete from service_job_earnings;
delete from service_job_tokens;
delete from service_job_extras;
delete from service_job_items;
delete from service_jobs;

-- Самозаказы клиентов (старый контур) и их чеки. Токены ссылаются на чеки,
-- пробеги — на заказы: сначала они.
delete from service_tokens;
delete from receipts;
delete from service_records;
delete from mileage_readings;
delete from orders;

-- 3. Тара, запчасти, оптовики — когда на них уже никто не ссылается.
delete from containers;
delete from warehouse_movements;
delete from warehouse_items;
delete from wholesale_buyers;

-- Деньги, смены, начисления (возвраты и оценки уже удалены выше, вместе с работами).
delete from earnings;
delete from manager_payments;
delete from mechanic_shifts;
delete from shifts;

-- Записи, уведомления, документы. (vehicle_media — кэш картинок по марке/модели, к клиентам не относится.)
delete from customer_outreach;
delete from bookings;
delete from client_notifications;
delete from vehicle_document_checks;

-- 4. Клиенты, машины, кабинеты приложения.
delete from client_password_resets;
delete from client_invites;
delete from client_account_vehicles;
delete from client_accounts;
delete from vehicles;
delete from customers;

-- След в журнале владельца: кто и когда чистил.
insert into audit_events (actor_type, actor_id, action, entity_type, entity_id, details)
values ('owner', 'sql', 'database_reset', 'database', '0', '{"scope":["stock","operations","customers"],"via":"supabase/maintenance/reset-test-data.sql"}');

commit;

-- Проверка: всё по нулям, каталог на месте.
select 'клиенты' as что, count(*) from customers
union all select 'машины', count(*) from vehicles
union all select 'заказы', count(*) from service_jobs
union all select 'тара', count(*) from containers
union all select 'масел в каталоге', count(*) from products;
