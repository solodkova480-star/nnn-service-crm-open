-- Правила удаления у связей мобильного приложения: одно место вместо трёх.
--
-- Таблицы client_account_vehicles, client_notifications и bookings описаны
-- дважды: 202608310002 объявляет их со всеми «on delete», а 202608310003 —
-- теми же «create table if not exists», но уже без них. На пустой базе
-- побеждает первый файл, и разницы не видно. На действующей базе не побеждает
-- никто: там таблицы создал рантайм (ensureMobileSchema, ensureBookingsSchema,
-- ensureNotificationsSchema) вообще без правил удаления, а оба файла начинаются
-- с «if not exists» и молча проходят мимо готовых таблиц. Из одного
-- репозитория выходили две разные схемы.
--
-- Чем это оборачивается: машину, которую сняли с учёта, база не отдаёт удалить
-- («на неё ссылается уведомление») вместо того, чтобы обнулить ссылку, а
-- уведомления и записи на приём чужой карточки продолжают висеть в списке
-- менеджера.
--
-- Поэтому связи приводятся к целевому виду не объявлением таблицы, а
-- drop/add constraint — так правило доезжает и туда, где таблица уже есть.
-- Имя существующего ключа не предполагается: его мог дать и рантайм.
-- client_accounts.customer_id здесь нет намеренно — там «no action» и в
-- 202608310002, и в 202608310003, менять нечего.
--
-- Файл идемпотентен: где правило уже такое, какое нужно, не выполняется ничего.
begin;

do $$
declare
  target record;
  child_rel regclass;
  con_name text;
  action_sql text;
begin
  for target in
    select * from (values
      -- 'c' = on delete cascade, 'n' = on delete set null (коды pg_constraint.confdeltype)
      ('client_account_vehicles', 'account_id', 'client_accounts', 'c'),
      ('client_account_vehicles', 'vehicle_id', 'vehicles', 'c'),
      ('client_notifications', 'customer_id', 'customers', 'c'),
      ('client_notifications', 'vehicle_id', 'vehicles', 'n'),
      ('bookings', 'customer_id', 'customers', 'c'),
      ('bookings', 'vehicle_id', 'vehicles', 'n'),
      ('bookings', 'account_id', 'client_accounts', 'n')
    ) as t(child, col, parent, on_delete)
  loop
    -- Таблицы может не быть вовсе: на пустой базе этот файл идёт после
    -- 202608310002, но на чужом стенде порядок мог быть любым.
    child_rel := to_regclass(format('public.%I', target.child));
    continue when child_rel is null;

    if exists (
      select 1 from pg_constraint con
      join pg_attribute att on att.attrelid = con.conrelid and att.attnum = con.conkey[1]
      where con.contype = 'f'
        and con.conrelid = child_rel
        and array_length(con.conkey, 1) = 1
        and att.attname = target.col
        -- confdeltype — тип "char", а значение из списка выше text: без
        -- приведения такого оператора в Postgres нет.
        and con.confdeltype::text = target.on_delete
    ) then
      continue;
    end if;

    for con_name in
      select con.conname from pg_constraint con
      join pg_attribute att on att.attrelid = con.conrelid and att.attnum = con.conkey[1]
      where con.contype = 'f'
        and con.conrelid = child_rel
        and array_length(con.conkey, 1) = 1
        and att.attname = target.col
    loop
      execute format('alter table public.%I drop constraint %I', target.child, con_name);
    end loop;

    action_sql := case target.on_delete when 'c' then 'cascade' else 'set null' end;
    execute format(
      'alter table public.%I add constraint %I foreign key (%I) references public.%I(id) on delete %s',
      target.child, target.child || '_' || target.col || '_fkey', target.col, target.parent, action_sql);
  end loop;
end $$;

commit;
