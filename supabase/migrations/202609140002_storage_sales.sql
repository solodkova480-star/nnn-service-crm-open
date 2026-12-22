-- Склад: бочки и канистры, продажа масла отдельно от работы, оптовые покупатели.
--
-- Как было. Вся тара лежала одним списком, и 208-литровая бочка ничем не
-- отличалась от литровой бутылки — кроме цифры объёма. Масло уходило только
-- через работу: продать канистру с собой, отпустить масло соседнему СТО или
-- случайному покупателю без машины система не умела. Деньги за такое
-- проходили мимо учёта, а остаток на складе расходился с реальностью.
--
-- Как стало.
--
-- Тип тары. У каждой ёмкости признак kind: drum — бочка, из которой льют
-- клиентам на посту; canister — канистра, которую продают с собой или льют из
-- неё же. Цена за литр у них разная, и в складе они показываются раздельно.
-- Что уже стоит на складе, раскладываем по объёму: меньше 20 литров — канистра.
--
-- Продажа масла (oil_sales). Списание идёт через те же движения склада
-- (stock_movements, type = 'retail'), поэтому остаток сходится по определению;
-- здесь же — деньги и покупатель. Покупатель бывает трёх видов: случайный без
-- карточки (walk_in), клиент сервиса после замены (client) и СТО по опту
-- (workshop). Опт часто берут под запись и рассчитываются в конце смены —
-- для этого признак paid.
--
-- Оптовые покупатели (wholesale_buyers). Соседние СТО со своей наценкой:
-- договор с каждым свой.

alter table public.containers
  add column if not exists kind text not null default 'drum';

do $$
begin
  alter table public.containers
    add constraint containers_kind_check check (kind in ('drum', 'canister'));
exception
  when duplicate_object then null;
end $$;

update public.containers set kind = 'canister' where nominal_ml < 20000 and kind = 'drum';

create table if not exists public.wholesale_buyers (
  id bigserial primary key,
  name text not null,
  phone text not null default '',
  markup_percent real,
  active integer not null default 1,
  note text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.oil_sales (
  id bigserial primary key,
  container_id bigint not null references public.containers(id),
  product_id bigint not null references public.products(id),
  volume_ml integer not null check (volume_ml > 0),
  price_per_liter_tiyn integer not null check (price_per_liter_tiyn >= 0),
  cost_per_liter_tiyn integer not null default 0,
  amount_tiyn integer not null check (amount_tiyn >= 0),
  buyer_kind text not null check (buyer_kind in ('walk_in', 'workshop', 'client')),
  workshop_id bigint references public.wholesale_buyers(id),
  customer_id bigint references public.customers(id),
  job_id bigint references public.service_jobs(id),
  payment_method text not null default 'cash',
  paid integer not null default 1,
  note text not null default '',
  sold_by text not null default '',
  created_at timestamptz not null default now()
);

-- Итог дня по продажам и долги СТО — самые частые вопросы к этой таблице.
create index if not exists idx_oil_sales_created on public.oil_sales (created_at);
create index if not exists idx_oil_sales_workshop_unpaid on public.oil_sales (workshop_id, created_at)
  where buyer_kind = 'workshop' and paid = 0;

alter table public.wholesale_buyers enable row level security;
alter table public.wholesale_buyers force row level security;
alter table public.oil_sales enable row level security;
alter table public.oil_sales force row level security;
