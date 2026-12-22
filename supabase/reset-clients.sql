-- Полная очистка клиентской части базы.
--
-- Стирает клиентов вместе со всем, что к ним привязано: телефоны, машины,
-- заказы, историю замен, напоминания, кабинеты, записи на визит, оплаты.
-- Остаётся то, чем живёт сам сервис: механики, каталог масел, бочки, склад,
-- смены, настройки и журнал.
--
-- Выполнять в Supabase → SQL Editor.
--
-- Порядок таблиц не придуман на глаз, а вычислен по всем внешним ключам базы:
-- сначала то, что ссылается, потом то, на что ссылаются. Часть таблиц
-- появляется только когда ими впервые пользуются, поэтому каждая проверяется
-- на существование — отсутствующая пропускается, а не роняет очистку.

-- ШАГ 1. Посмотреть, что будет удалено. Выполнить отдельно, до очистки.
select 'клиенты' as что, count(*) as сколько from public.customers
union all select 'машины', count(*) from public.vehicles
union all select 'задания', count(*) from public.service_jobs
union all select 'записи о заменах', count(*) from public.service_job_records
union all select 'напоминания', count(*) from public.service_reminders
union all select 'кабинеты клиентов', count(*) from public.client_accounts
union all select 'записи на визит', count(*) from public.bookings
union all select 'оплаты', count(*) from public.manager_payments;

-- ШАГ 2. Очистка. Выделить блок do $$ ... $$; целиком и выполнить.
-- Весь блок — одна транзакция: ошибка отменит его целиком, половины
-- удалённых клиентов не останется.
do $$
declare
  target text;
begin
  -- Движения склада ссылаются и на задания, и на старые заказы. Отвязываем, а
  -- не удаляем: расход масла из бочки — факт склада, он остаётся в истории.
  if to_regclass('public.stock_movements') is not null then
    update public.stock_movements set job_id = null where job_id is not null;
    update public.stock_movements set order_id = null where order_id is not null;
  end if;

  foreach target in array array[
    'service_tokens',
    'service_records',
    'mileage_readings',
    'mileage_corrections',
    'vehicle_document_checks',
    'earnings',
    'service_reminders',
    'client_account_vehicles',
    'bookings',
    'client_notifications',
    'client_invites',
    'service_job_tokens',
    'service_job_earnings',
    'service_job_extras',
    'receipts',
    'service_job_records',
    'client_password_resets',
    'client_accounts',
    'orders',
    'service_job_items',
    'service_jobs',
    'vehicles',
    'manager_payments',
    'customers'
  ]
  loop
    if to_regclass('public.' || target) is not null then
      execute format('delete from public.%I', target);
    end if;
  end loop;
end $$;

-- ШАГ 3. Проверка: всё по нулям.
select 'клиенты' as что, count(*) as сколько from public.customers
union all select 'машины', count(*) from public.vehicles
union all select 'задания', count(*) from public.service_jobs
union all select 'кабинеты клиентов', count(*) from public.client_accounts;

-- ШАГ 4 (по желанию). Вернуть бочкам полный объём.
-- Нужно, только если бочки физически полные, а в системе остаток уменьшен
-- тестовыми заливками. Если масло реально расходовали — не трогать.
-- update public.containers set remaining_ml = nominal_ml, status = 'sealed';
-- delete from public.stock_movements;
