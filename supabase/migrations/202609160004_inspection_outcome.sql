-- Отметка стойки по рекомендациям механика (аудит 16.09.2026, #43).
-- Рекомендация исчезала с экрана менеджера через 36 часов без следа: никто не
-- знал, предлагали ли клиенту колодки. Теперь стойка отмечает исход, отмеченная
-- работа уходит с экрана, исход виден в истории визита.
ALTER TABLE public.job_inspections ADD COLUMN IF NOT EXISTS handled_at TIMESTAMPTZ;
ALTER TABLE public.job_inspections ADD COLUMN IF NOT EXISTS handled_outcome TEXT NOT NULL DEFAULT '';
ALTER TABLE public.job_inspections ADD COLUMN IF NOT EXISTS handled_by TEXT NOT NULL DEFAULT '';
