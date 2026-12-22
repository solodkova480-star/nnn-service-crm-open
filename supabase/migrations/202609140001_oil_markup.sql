-- Цена масла для клиента задаётся сервисом, а не прайсом поставщика.
--
-- Как было. В каталоге у масла одна цена за литр — price_per_liter_tiyn, и
-- она же уходила клиенту. Приезжала она из прайса поставщика, то есть из
-- цены, по которой сервис масло ПОКУПАЕТ. Сколько на этом остаётся, зависело
-- от скидки в заказе и от фасовки: на бочке выходило около 40 %, на литровой
-- бутылке — 13 %, и увидеть это можно было только руками в калькуляторе.
--
-- Как стало. Владелец задаёт наценку в процентах от закупки (markup_percent)
-- или прямую цену за литр (sale_price_per_liter_tiyn). Ручная цена сильнее
-- наценки; если не задано ни то, ни другое, работает общая наценка сервиса из
-- app_settings (ключ oil_markup_percent, по умолчанию 30 %).
--
-- Почему обе колонки пустые, а не с умолчанием. Пустая наценка означает «эта
-- позиция не настроена, бери общую». Ноль — это осознанная цена по закупке,
-- в ноль маржи. Значения разные по смыслу, и default их бы склеил.
--
-- Откуда берётся закупка. Из бочки (containers.cost_per_liter_tiyn) — цена
-- конкретной партии. Пока бочку не завели, закупка неизвестна, и наценке не
-- от чего считаться: тогда остаётся прайсовая цена из каталога.

alter table public.products
  add column if not exists markup_percent real;

alter table public.products
  add column if not exists sale_price_per_liter_tiyn integer;

-- Наценка до 500 %: выше — это опечатка в поле, а не цена. Отрицательной
-- наценки не бывает: продажа ниже закупки оформляется гарантией, а не ценой.
do $$
begin
  alter table public.products
    add constraint products_markup_percent_range
    check (markup_percent is null or (markup_percent >= 0 and markup_percent <= 500));
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.products
    add constraint products_sale_price_non_negative
    check (sale_price_per_liter_tiyn is null or sale_price_per_liter_tiyn >= 0);
exception
  when duplicate_object then null;
end $$;
