-- Удалить одного клиента по телефону — со всеми его машинами, заказами,
-- платежами, записями и кабинетом приложения. Для тестового клиента,
-- заведённого среди настоящих.
--
-- 1. Впиши телефон в строке ниже ровно так, как он записан в CRM
--    (посмотреть: select id, name, phone from customers order by id desc).
-- 2. Запусти целиком. Одна транзакция: либо всё, либо ничего.

begin;

create temp table victim on commit drop as
  select id from customers where phone = '+77781836240';   -- <-- телефон клиента

create temp table victim_vehicles on commit drop as
  select id from vehicles where customer_id in (select id from victim);

create temp table victim_jobs on commit drop as
  select id from service_jobs where customer_id in (select id from victim)
    or vehicle_id in (select id from victim_vehicles);

-- Склад: движения по заказам клиента отвязываем (масло уже списано — остаток
-- на бочке не возвращаем, иначе склад разойдётся с реальностью).
update stock_movements set job_id = null where job_id in (select id from victim_jobs);
-- Продажи со склада этому клиенту (канистра на долив при визите) ссылаются на работу.
delete from oil_sales where customer_id in (select id from victim) or job_id in (select id from victim_jobs);

delete from service_reminders where service_record_id in (select id from service_job_records where job_id in (select id from victim_jobs))
  or customer_id in (select id from victim) or vehicle_id in (select id from victim_vehicles);
-- Оценки и возвраты ссылаются на работы — раньше самих работ.
delete from job_ratings where job_id in (select id from victim_jobs) or customer_id in (select id from victim);
delete from payment_refunds where job_id in (select id from victim_jobs) or customer_id in (select id from victim);
delete from job_inspections where job_id in (select id from victim_jobs);
delete from service_job_records where job_id in (select id from victim_jobs);
delete from service_job_earnings where job_id in (select id from victim_jobs);
delete from service_job_tokens where job_id in (select id from victim_jobs);
delete from service_job_extras where job_id in (select id from victim_jobs);
delete from service_job_items where job_id in (select id from victim_jobs);
delete from service_jobs where id in (select id from victim_jobs);

delete from service_tokens where order_id in (select id from orders where customer_id in (select id from victim) or vehicle_id in (select id from victim_vehicles));
delete from receipts where order_id in (select id from orders where customer_id in (select id from victim) or vehicle_id in (select id from victim_vehicles));
delete from service_records where order_id in (select id from orders where customer_id in (select id from victim) or vehicle_id in (select id from victim_vehicles));
delete from mileage_readings where vehicle_id in (select id from victim_vehicles)
  or order_id in (select id from orders where customer_id in (select id from victim) or vehicle_id in (select id from victim_vehicles));
delete from orders where customer_id in (select id from victim) or vehicle_id in (select id from victim_vehicles);

delete from manager_payments where customer_id in (select id from victim);
delete from customer_outreach where customer_id in (select id from victim);
delete from bookings where customer_id in (select id from victim);
delete from client_notifications where customer_id in (select id from victim);
delete from vehicle_document_checks where vehicle_id in (select id from victim_vehicles);

delete from client_password_resets where account_id in (select id from client_accounts where customer_id in (select id from victim));
delete from client_invites where customer_id in (select id from victim) or vehicle_id in (select id from victim_vehicles);
delete from client_account_vehicles where vehicle_id in (select id from victim_vehicles)
  or account_id in (select id from client_accounts where customer_id in (select id from victim));
delete from client_accounts where customer_id in (select id from victim);
delete from vehicles where id in (select id from victim_vehicles);
delete from customers where id in (select id from victim);

insert into audit_events (actor_type, actor_id, action, entity_type, entity_id, details)
select 'owner', 'sql', 'customer_deleted', 'customer', id::text, '{"via":"supabase/maintenance/delete-customer.sql"}' from victim;

commit;
