-- Снимки цен в момент операции (аудит 16.09.2026, #14 и #16/#56).
--
-- 1. stock_movements.sale_price_per_liter_tiyn — цена литра клиенту на момент
--    списания масла под работу. Маржа по маслу в сводке владельца считалась по
--    сегодняшней наценке и переписывала прошлые периоды при каждой её смене.
--    Старые строки остаются NULL — для них отчёт берёт сегодняшнюю цену и
--    говорит об этом словами.
-- 2. service_job_extras.labor_price_tiyn / list_price_tiyn — цена работы в этом
--    заказе (с правкой менеджера) и прайс владельца на тот момент. Без этого
--    владелец не видел, продавали ли работу ниже прайса.
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS sale_price_per_liter_tiyn BIGINT;
ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS labor_price_tiyn BIGINT NOT NULL DEFAULT 0;
ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS list_price_tiyn BIGINT NOT NULL DEFAULT 0;
