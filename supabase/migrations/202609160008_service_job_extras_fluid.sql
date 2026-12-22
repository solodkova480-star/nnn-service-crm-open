-- Жидкость под услугой заказа (16.09.2026).
-- «Замена антифриза», «Замена тормозной жидкости», «Замена жидкости ГУР» — это
-- литры со склада жидкостей. Менеджер при оплате выбирает товар и объём; литры
-- списываются из тары сразу (как фильтр со склада запчастей), цена клиенту
-- фиксируется в строке. Снятие услуги или отмена заказа до работ возвращает
-- литры в тару корректировкой.
ALTER TABLE public.service_job_extras ADD COLUMN IF NOT EXISTS fluid_product_id BIGINT;
ALTER TABLE public.service_job_extras ADD COLUMN IF NOT EXISTS fluid_container_id BIGINT;
ALTER TABLE public.service_job_extras ADD COLUMN IF NOT EXISTS fluid_volume_ml BIGINT NOT NULL DEFAULT 0;
ALTER TABLE public.service_job_extras ADD COLUMN IF NOT EXISTS fluid_price_tiyn BIGINT NOT NULL DEFAULT 0;
