-- Ссылка на переделанную работу и на выжившую карточку: тип как у id и
-- настоящая связь.
--
-- warranty_for_job_id (202609020007) и merged_into_id (202609020008) добавлены
-- как integer и ни на что не ссылаются, хотя service_jobs.id и customers.id —
-- bigint. База ничего не проверяет: в эти колонки можно положить номер работы,
-- которой нет, или указатель карточки на саму себя.
--
-- В обоих случаях ломается не база, а экран. Сводка владельца считает убыток на
-- брак через join с исходной работой (owner/summary): ссылка в никуда — и
-- переделка молча уезжает из расчёта. Приёмка идёт по указателю объединения до
-- живой карточки и на самоссылке упирается в ограничитель цикла — менеджер
-- получает «карточка в цепочке объединений» на ровном месте.
--
-- Порядок: сначала убрать то, что уже не сходится (иначе ограничение просто не
-- добавится), потом тип, потом ключ. Проверки состояния — чтобы файл можно было
-- прогнать повторно.
begin;

-- 1. Ссылки, за которыми ничего нет ------------------------------------------
-- Накопиться они могли только пока связи не было. Ссылка на удалённую работу и
-- ссылка на саму себя означают одно и то же — ссылки нет.
update public.service_jobs j
   set warranty_for_job_id = null
 where j.warranty_for_job_id is not null
   and (j.warranty_for_job_id = j.id
        or not exists (select 1 from public.service_jobs o where o.id = j.warranty_for_job_id));

update public.customers c
   set merged_into_id = null
 where c.merged_into_id is not null
   and (c.merged_into_id = c.id
        or not exists (select 1 from public.customers p where p.id = c.merged_into_id));

-- 2. Тип как у того, на что ссылаемся ----------------------------------------
do $$
declare
  target record;
begin
  for target in
    select * from (values
      ('service_jobs', 'warranty_for_job_id'),
      ('customers', 'merged_into_id')
    ) as t(table_name, column_name)
  loop
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'public'
        and table_name = target.table_name
        and column_name = target.column_name
        and data_type = 'integer'
    ) then
      execute format('alter table public.%I alter column %I type bigint', target.table_name, target.column_name);
    end if;
  end loop;
end $$;

-- 3. Связи и запрет ссылаться на себя ----------------------------------------
-- Удаление — restrict, а не cascade: ни работы, ни карточки приложение не
-- удаляет вовсе, и если такая команда придёт руками, правильный ответ базы —
-- отказать, а не утащить за собой переделку или объединение.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'service_jobs_warranty_for_job_id_fkey') then
    alter table public.service_jobs
      add constraint service_jobs_warranty_for_job_id_fkey
      foreign key (warranty_for_job_id) references public.service_jobs(id)
      on update restrict on delete restrict;
  end if;

  if not exists (select 1 from pg_constraint where conname = 'service_jobs_warranty_not_self') then
    alter table public.service_jobs
      add constraint service_jobs_warranty_not_self
      check (warranty_for_job_id is null or warranty_for_job_id <> id);
  end if;

  if not exists (select 1 from pg_constraint where conname = 'customers_merged_into_id_fkey') then
    alter table public.customers
      add constraint customers_merged_into_id_fkey
      foreign key (merged_into_id) references public.customers(id)
      on update restrict on delete restrict;
  end if;

  if not exists (select 1 from pg_constraint where conname = 'customers_merged_not_self') then
    alter table public.customers
      add constraint customers_merged_not_self
      check (merged_into_id is null or merged_into_id <> id);
  end if;
end $$;

commit;
