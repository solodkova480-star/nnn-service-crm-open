-- Отчёт: что лежит в базе. Ничего не меняет.
-- Запускать перед любой чисткой и сравнивать с ожиданиями.

select 'клиенты'                as что, count(*) as сколько from customers
union all select 'машины',                 count(*) from vehicles
union all select 'кабинеты приложения',    count(*) from client_accounts
union all select 'заказы всего',           count(*) from service_jobs
union all select 'заказы открытые',        count(*) from service_jobs where status in ('ready', 'in_progress')
union all select 'заказы закрытые',        count(*) from service_jobs where status = 'completed'
union all select 'платежи подтверждённые', count(*) from manager_payments where status = 'confirmed'
union all select 'сумма платежей, ₸',      coalesce(sum(amount_tiyn), 0) / 100 from manager_payments where status = 'confirmed'
union all select 'возвраты клиентам',      count(*) from payment_refunds
union all select 'сумма возвратов, ₸',     coalesce(sum(amount_tiyn), 0) / 100 from payment_refunds
union all select 'оценки клиентов',        count(*) from job_ratings
union all select 'записи на замену',       count(*) from bookings
union all select 'смены механиков',        count(*) from mechanic_shifts
union all select 'тара на складе',         count(*) from containers
union all select 'движения по таре',       count(*) from stock_movements
union all select 'продажи со склада',      count(*) from oil_sales
union all select 'запчасти',               count(*) from warehouse_items
union all select 'СТО-оптовики',           count(*) from wholesale_buyers
union all select 'масел в каталоге (не трогаем)', count(*) from products
union all select 'сотрудников (не трогаем)',      count(*) from employees;

-- Кто именно в клиентах: последние 50.
select c.id, c.name, c.phone, c.created_at::date as заведён,
  (select count(*) from vehicles v where v.customer_id = c.id) as машин,
  (select count(*) from service_jobs j where j.customer_id = c.id) as заказов,
  (select coalesce(sum(p.amount_tiyn), 0) / 100 from manager_payments p where p.customer_id = c.id and p.status = 'confirmed') as оплачено_тг
from customers c
order by c.id desc
limit 50;
