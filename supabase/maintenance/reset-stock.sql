-- Только склад: тара, движения, продажи со склада, запчасти, СТО-оптовики.
-- Клиенты, заказы и каталог масел остаются.
--
-- Бочки, из которых уже лили клиентам (на них ссылаются позиции работ и
-- старые заказы), удалить нельзя — база не даст, и не надо: история замен
-- должна знать, из какой бочки лили. Такие бочки обнуляются и остаются
-- пустыми; всё остальное удаляется.

begin;

create temp table keep_containers on commit drop as
  select distinct container_id as id from service_job_items
  union
  select distinct container_id from orders where container_id is not null;

-- Продажи со склада уходят целиком (это тестовые продажи).
delete from oil_sales;

-- Бочки с историей — в «пустые», движения по ним остаются.
update containers set status = 'empty', remaining_ml = 0
  where id in (select id from keep_containers);

-- Остальная тара — со всеми движениями.
delete from stock_movements where container_id not in (select id from keep_containers);
delete from containers where id not in (select id from keep_containers);

-- Запчасти и оптовики.
delete from warehouse_movements;
delete from warehouse_items;
delete from wholesale_buyers;

insert into audit_events (actor_type, actor_id, action, entity_type, entity_id, details)
values ('owner', 'sql', 'database_reset', 'database', '0', '{"scope":["stock"],"via":"supabase/maintenance/reset-stock.sql"}');

commit;

select 'тара всего' as что, count(*) from containers
union all select 'тара с остатком', count(*) from containers where remaining_ml > 0
union all select 'запчасти', count(*) from warehouse_items;
