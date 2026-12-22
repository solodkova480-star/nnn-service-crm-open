create table if not exists public.vehicle_filter_cache (
  cache_key text primary key check (length(cache_key) between 1 and 1200),
  filters_json text not null check (length(filters_json) between 2 and 50000),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists idx_vehicle_filter_cache_expires_at
  on public.vehicle_filter_cache(expires_at);

alter table public.vehicle_filter_cache enable row level security;

-- Права как у остальных таблиц: работает только сервисная роль. Роли проверяем
-- перед выдачей — их заводит Supabase, а на голом Postgres (накат из
-- /docker-entrypoint-initdb.d) их нет, и безусловный revoke обрывал бы
-- инициализацию базы на этом файле.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on public.vehicle_filter_cache from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on public.vehicle_filter_cache from authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant select, insert, update, delete on public.vehicle_filter_cache to service_role';
  end if;
end $$;
