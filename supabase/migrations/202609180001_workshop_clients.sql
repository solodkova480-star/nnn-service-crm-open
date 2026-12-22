-- Клиенты СТО-партнёров (18.09.2026).
--
-- СТО меняют клиентам контрактные моторы и заливают наше обкаточное масло
-- (по закупке). Такого клиента заводят сразу — на его телефон, с отметкой,
-- через какое СТО пришёл, и напоминанием об обкатке; к нам он приедет на
-- первую замену уже известным. Три послабления схемы, все обратно совместимы;
-- код повторяет их на лету (src/lib/workshop-clients.server.ts), если миграция
-- не применена.

-- 1. Через какое СТО пришёл клиент. NULL — наш клиент. Ставится при заведении
--    карточки и не переписывается.
ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS workshop_id BIGINT REFERENCES public.wholesale_buyers(id);
CREATE INDEX IF NOT EXISTS idx_customers_workshop ON public.customers (workshop_id) WHERE workshop_id IS NOT NULL;

-- 2. Откуда данные машины: техпаспорт загружен файлом, переписан вручную с
--    бумажного, или со слов клиента.
ALTER TABLE public.vehicles ADD COLUMN IF NOT EXISTS document_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE public.vehicles DROP CONSTRAINT IF EXISTS vehicles_document_status_check;
ALTER TABLE public.vehicles ADD CONSTRAINT vehicles_document_status_check CHECK (document_status IN ('none', 'manual', 'file'));
UPDATE public.vehicles SET document_status = 'file'
  WHERE document_status = 'none' AND EXISTS (SELECT 1 FROM public.vehicle_document_checks d WHERE d.vehicle_id = vehicles.id);

-- 3. Напоминание об обкатке живёт без записи о работе (масло залили на СТО):
--    service_record_id становится необязательным. UNIQUE и FK остаются —
--    несколько NULL в уникальном индексе допустимы.
ALTER TABLE public.service_reminders ALTER COLUMN service_record_id DROP NOT NULL;
