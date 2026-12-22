-- Услуга «замена фильтра» закрывается конкретной деталью со склада запчастей.
-- Артикул и цена фиксируются на момент продажи: склад потом переоценят,
-- а бланк клиента и отчёт за месяц должны остаться как были.
ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS warehouse_item_id BIGINT;
ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS part_sku TEXT NOT NULL DEFAULT '';
ALTER TABLE service_job_extras ADD COLUMN IF NOT EXISTS part_price_tiyn BIGINT NOT NULL DEFAULT 0;
